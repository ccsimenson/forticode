import { promises as fs } from 'node:fs';
import path from 'node:path';
import { analyzeAst } from './analyzers/ast.js';
import { analyzeHtml } from './analyzers/html.js';
import { loadConfig, type RuleSetting } from './config.js';
import { filterInlineIgnoredFindings, parseInlineIgnores } from './ignores.js';
import { getRule } from './rules.js';
import { SEVERITY_ORDER, type Finding, type ScanOptions, type ScanReport, type Severity } from './types.js';

export const TOOL_NAME = 'forticode';
export const TOOL_VERSION = '0.2.0';

const DEFAULT_IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  '.next',
  '.vite',
  'coverage',
  'release',
]);

const HTML_EXTENSIONS = new Set(['.html', '.htm']);
const CODE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx']);

function shouldIgnore(relPath: string, entryName: string, extraIgnores: Set<string>): boolean {
  if (DEFAULT_IGNORED_DIRS.has(entryName)) return true;
  if (extraIgnores.has(entryName)) return true;
  const normalized = relPath.split(path.sep).join('/');
  for (const pattern of extraIgnores) {
    const clean = pattern.replace(/^\/+|\/+$/g, '');
    if (!clean) continue;
    if (normalized === clean || normalized.startsWith(`${clean}/`)) {
      return true;
    }
  }
  return false;
}

async function collectFiles(rootDir: string, extraIgnores: Set<string>): Promise<string[]> {
  const results: string[] = [];

  async function walkDir(currentDir: string): Promise<void> {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(rootDir, fullPath);
      if (shouldIgnore(relPath, entry.name, extraIgnores)) continue;

      if (entry.isDirectory()) {
        await walkDir(fullPath);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (HTML_EXTENSIONS.has(ext) || CODE_EXTENSIONS.has(ext)) {
          results.push(fullPath);
        }
      }
    }
  }

  await walkDir(rootDir);
  results.sort();
  return results;
}

async function detectElectronFromPackageJson(rootDir: string): Promise<{ isElectron: boolean; hasFusesDep: boolean }> {
  const pkgPath = path.join(rootDir, 'package.json');
  try {
    const raw = await fs.readFile(pkgPath, 'utf8');
    const pkg = JSON.parse(raw) as Record<string, Record<string, string> | undefined>;
    const allDeps = {
      ...(pkg.dependencies ?? {}),
      ...(pkg.devDependencies ?? {}),
      ...(pkg.peerDependencies ?? {}),
    };
    const isElectron = 'electron' in allDeps;
    const hasFusesDep = '@electron/fuses' in allDeps || '@electron-forge/plugin-fuses' in allDeps;
    return { isElectron, hasFusesDep };
  } catch {
    return { isElectron: false, hasFusesDep: false };
  }
}

function summarizeFindings(findings: Finding[]): Record<Severity, number> {
  const counts: Record<Severity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
  };
  for (const f of findings) {
    counts[f.severity] += 1;
  }
  return counts;
}

function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) => {
    const sevDiff = SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity];
    if (sevDiff !== 0) return sevDiff;
    const fileDiff = a.location.file.localeCompare(b.location.file);
    if (fileDiff !== 0) return fileDiff;
    return (a.location.line ?? 0) - (b.location.line ?? 0);
  });
}

function applyRuleOverrides(findings: Finding[], rules: Record<string, RuleSetting>): Finding[] {
  const result: Finding[] = [];
  for (const finding of findings) {
    const override = rules[finding.ruleId];
    if (override === 'off') continue;
    if (override) {
      result.push({ ...finding, severity: override });
    } else {
      result.push(finding);
    }
  }
  return result;
}

/**
 * Scan a directory or single file for Electron security and CSP issues.
 */
export async function scanTarget(targetPath: string, options: ScanOptions = {}): Promise<ScanReport> {
  const resolvedTarget = path.resolve(targetPath);
  const stat = await fs.stat(resolvedTarget);
  const rootDir = stat.isFile() ? path.dirname(resolvedTarget) : resolvedTarget;

  const loadedConfig = options.noConfig
    ? { config: {} }
    : await loadConfig(rootDir, options.configPath);
  const cfg = loadedConfig.config;

  const extraIgnores = new Set([...(cfg.ignore ?? []), ...(options.ignore ?? [])]);
  const allowDevLocalhost = options.allowDevLocalhost ?? cfg.allowDevLocalhost ?? false;
  const mergedRules: Record<string, RuleSetting> = {
    ...(cfg.rules ?? {}),
    ...(options.rules ?? {}),
  };

  const files = stat.isFile() ? [resolvedTarget] : await collectFiles(rootDir, extraIgnores);

  const pkgInfo = stat.isDirectory()
    ? await detectElectronFromPackageJson(rootDir)
    : { isElectron: false, hasFusesDep: false };

  const findings: Finding[] = [];
  let cspSourcesFound = 0;
  let usesElectronInCode = false;
  let hasBrowserWindow = false;
  let hasNavigationGuard = false;
  let hasFusesConfig = false;

  for (const file of files) {
    const relFile = path.relative(rootDir, file).split(path.sep).join('/');
    const ext = path.extname(file).toLowerCase();
    const content = await fs.readFile(file, 'utf8');
    const inlineIgnores = parseInlineIgnores(content);

    if (HTML_EXTENSIONS.has(ext)) {
      const res = analyzeHtml(content, relFile, { allowDevLocalhost });
      findings.push(...filterInlineIgnoredFindings(res.findings, inlineIgnores));
      cspSourcesFound += res.cspCount;
    } else if (CODE_EXTENSIONS.has(ext)) {
      const res = analyzeAst(content, relFile, { allowDevLocalhost });
      findings.push(...filterInlineIgnoredFindings(res.findings, inlineIgnores));
      cspSourcesFound += res.cspCount;
      if (res.usesElectron) usesElectronInCode = true;
      if (res.hasBrowserWindow) hasBrowserWindow = true;
      if (res.hasNavigationGuard) hasNavigationGuard = true;
      if (res.hasFusesConfig) hasFusesConfig = true;
    }
  }

  const isElectronProject = pkgInfo.isElectron || usesElectronInCode;

  // Project-level checks only run when scanning a directory
  if (stat.isDirectory() && isElectronProject) {
    if (cspSourcesFound === 0) {
      const rule = getRule('electron-missing-csp');
      findings.push({
        ruleId: rule.id,
        severity: rule.severity,
        category: rule.category,
        message: 'No Content-Security-Policy <meta> tag or `onHeadersReceived` CSP header found in this Electron project.',
        remediation: rule.remediation,
        location: { file: '.' },
      });
    }

    if (hasBrowserWindow && !hasNavigationGuard) {
      const rule = getRule('electron-missing-navigation-guards');
      findings.push({
        ruleId: rule.id,
        severity: rule.severity,
        category: rule.category,
        message: 'BrowserWindow is used without `will-navigate` or `setWindowOpenHandler` navigation restrictions.',
        remediation: rule.remediation,
        location: { file: '.' },
      });
    }

    if (!hasFusesConfig && !pkgInfo.hasFusesDep) {
      const rule = getRule('electron-missing-fuses');
      findings.push({
        ruleId: rule.id,
        severity: rule.severity,
        category: rule.category,
        message: 'No Electron Fuses (`@electron/fuses` / `FusesPlugin` / `flipFuses`) configuration detected.',
        remediation: rule.remediation,
        location: { file: 'package.json' },
      });
    }
  }

  const configured = applyRuleOverrides(findings, mergedRules);
  const sorted = sortFindings(configured);

  return {
    tool: {
      name: TOOL_NAME,
      version: TOOL_VERSION,
    },
    target: targetPath,
    timestamp: new Date().toISOString(),
    findings: sorted,
    summary: {
      total: sorted.length,
      bySeverity: summarizeFindings(sorted),
      filesScanned: files.length,
      cspSourcesFound,
      isElectronProject,
    },
  };
}
