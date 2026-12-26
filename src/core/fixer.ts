import { promises as fs } from 'node:fs';
import path from 'node:path';
import { parse as parseAst, type TSESTree } from '@typescript-eslint/typescript-estree';
import { parse as parseHtml, type DefaultTreeAdapterTypes } from 'parse5';
import { loadConfig, type FortiCodeConfig } from './config.js';
import { fixCsp } from './csp/fixer.js';
import { parseInlineIgnores, type InlineIgnoreMap } from './ignores.js';

type HtmlNode = DefaultTreeAdapterTypes.Node;
type HtmlElement = DefaultTreeAdapterTypes.Element;

interface TextEdit {
  start: number;
  end: number;
  replacement: string;
  ruleId: string;
  description: string;
  line?: number;
}

export interface AppliedFix {
  file: string;
  ruleId: string;
  description: string;
  line?: number;
}

export interface FileFixResult {
  content: string;
  changed: boolean;
  fixes: AppliedFix[];
}

export interface FixOptions {
  /** Preview fixes without writing changes to disk */
  dryRun?: boolean;
  /** Additional directories or relative paths to ignore */
  ignore?: string[];
  /** Explicit path to a FortiCode config file */
  configPath?: string;
  /** Preloaded config overrides */
  config?: FortiCodeConfig;
}

export interface FixReport {
  target: string;
  dryRun: boolean;
  filesChecked: number;
  filesModified: number;
  totalFixes: number;
  fixes: AppliedFix[];
}

const SKIP_AST_KEYS = new Set(['parent', 'loc', 'range', 'tokens', 'comments']);
const HTML_EXTENSIONS = new Set(['.html', '.htm']);
const CODE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx']);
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

const WEB_PREF_FIXES: Record<string, { badValue: boolean; goodValue: boolean; ruleId: string }> = {
  nodeIntegration: { badValue: true, goodValue: false, ruleId: 'electron-node-integration' },
  nodeIntegrationInWorker: { badValue: true, goodValue: false, ruleId: 'electron-node-integration' },
  nodeIntegrationInSubFrames: { badValue: true, goodValue: false, ruleId: 'electron-node-integration' },
  contextIsolation: { badValue: false, goodValue: true, ruleId: 'electron-context-isolation-disabled' },
  sandbox: { badValue: false, goodValue: true, ruleId: 'electron-sandbox-disabled' },
  webSecurity: { badValue: false, goodValue: true, ruleId: 'electron-web-security-disabled' },
  allowRunningInsecureContent: {
    badValue: true,
    goodValue: false,
    ruleId: 'electron-allow-running-insecure-content',
  },
  experimentalFeatures: { badValue: true, goodValue: false, ruleId: 'electron-experimental-features' },
};

const FUSE_FIXES: Record<string, { badValue: boolean; goodValue: boolean }> = {
  RunAsNode: { badValue: true, goodValue: false },
  EnableNodeOptionsEnvironmentVariable: { badValue: true, goodValue: false },
  EnableNodeCliInspectArguments: { badValue: true, goodValue: false },
  EnableEmbeddedAsarIntegrityValidation: { badValue: false, goodValue: true },
  OnlyLoadAppFromAsar: { badValue: false, goodValue: true },
};

const INSECURE_WEBVIEW_ATTRS = new Set([
  'nodeintegration',
  'nodeintegrationinsubframes',
  'allowpopups',
  'disablewebsecurity',
]);

function isRuleSuppressed(
  ruleId: string,
  line: number | undefined,
  ignores: InlineIgnoreMap,
  config?: FortiCodeConfig,
): boolean {
  if (config?.rules?.[ruleId] === 'off') return true;
  if (ignores.disableAllFile) return true;
  if (ignores.fileRules.has(ruleId)) return true;
  if (line !== undefined && ignores.lineRules.has(line)) {
    const lineSet = ignores.lineRules.get(line);
    if (lineSet === null || lineSet?.has(ruleId)) return true;
  }
  return false;
}

function isAstNode(value: unknown): value is TSESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof (value as { type: unknown }).type === 'string'
  );
}

function walkAst(node: TSESTree.Node, visitor: (current: TSESTree.Node) => void): void {
  visitor(node);
  const record = node as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (SKIP_AST_KEYS.has(key)) continue;
    const child = record[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isAstNode(item)) walkAst(item, visitor);
      }
    } else if (isAstNode(child)) {
      walkAst(child, visitor);
    }
  }
}

function getPropertyName(key: TSESTree.PropertyName | TSESTree.PrivateIdentifier, computed: boolean): string | null {
  if (!computed) {
    if (key.type === 'Identifier') return key.name;
    if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
    return null;
  }
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  if (key.type === 'MemberExpression' && !key.computed && key.property.type === 'Identifier') {
    return key.property.name;
  }
  return null;
}

function getCalleeMethodName(callee: TSESTree.Expression | TSESTree.Super): string | null {
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier') {
    return callee.property.name;
  }
  return null;
}

function formatStringLiteralLikeOriginal(rawOriginal: string, newValue: string): string {
  const quote = rawOriginal[0];
  if (quote === "'") {
    return `'${newValue.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  }
  if (quote === '"') {
    return `"${newValue.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  if (quote === '`') {
    return `\`${newValue.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${')}\``;
  }
  return JSON.stringify(newValue);
}

function applyEdits(content: string, edits: TextEdit[]): string {
  // Sort descending by start offset and skip any overlapping ranges
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  let result = content;
  let lastStart = Infinity;

  for (const edit of sorted) {
    if (edit.end > lastStart) continue;
    result = `${result.slice(0, edit.start)}${edit.replacement}${result.slice(edit.end)}`;
    lastStart = edit.start;
  }

  return result;
}

function collectAstEdits(
  content: string,
  filePath: string,
  ignores: InlineIgnoreMap,
  config?: FortiCodeConfig,
): TextEdit[] {
  const edits: TextEdit[] = [];
  const isJsx = /\.(jsx|tsx)$/i.test(filePath);
  let ast: TSESTree.Program;

  try {
    ast = parseAst(content, { loc: true, range: true, jsx: isJsx });
  } catch {
    return edits;
  }

  function inspectFusesObject(obj: TSESTree.ObjectExpression): void {
    for (const prop of obj.properties) {
      if (prop.type !== 'Property') continue;
      const name = getPropertyName(prop.key, prop.computed);
      if (!name) continue;
      const fix = FUSE_FIXES[name];
      if (!fix) continue;

      if (prop.value.type === 'Literal' && prop.value.value === fix.badValue) {
        const line = prop.loc.start.line;
        if (isRuleSuppressed('electron-insecure-fuse', line, ignores, config)) continue;
        edits.push({
          start: prop.value.range[0],
          end: prop.value.range[1],
          replacement: String(fix.goodValue),
          ruleId: 'electron-insecure-fuse',
          description: `Set Electron Fuse \`${name}\` to \`${String(fix.goodValue)}\``,
          line,
        });
      }
    }
  }

  walkAst(ast, (node) => {
    // 1. BrowserWindow / BrowserView / WebContentsView webPreferences
    if (node.type === 'NewExpression') {
      const ctorName =
        node.callee.type === 'Identifier'
          ? node.callee.name
          : node.callee.type === 'MemberExpression' &&
              !node.callee.computed &&
              node.callee.property.type === 'Identifier'
            ? node.callee.property.name
            : null;

      if (ctorName === 'BrowserWindow' || ctorName === 'BrowserView' || ctorName === 'WebContentsView') {
        const firstArg = node.arguments[0];
        if (firstArg?.type === 'ObjectExpression') {
          for (const prop of firstArg.properties) {
            if (prop.type !== 'Property') continue;
            if (getPropertyName(prop.key, prop.computed) !== 'webPreferences') continue;
            if (prop.value.type !== 'ObjectExpression') continue;

            for (const pref of prop.value.properties) {
              if (pref.type !== 'Property') continue;
              const prefName = getPropertyName(pref.key, pref.computed);
              if (!prefName) continue;
              const spec = WEB_PREF_FIXES[prefName];
              if (!spec) continue;
              if (pref.value.type !== 'Literal' || pref.value.value !== spec.badValue) continue;

              const line = pref.loc.start.line;
              if (isRuleSuppressed(spec.ruleId, line, ignores, config)) continue;

              edits.push({
                start: pref.value.range[0],
                end: pref.value.range[1],
                replacement: String(spec.goodValue),
                ruleId: spec.ruleId,
                description: `Set \`webPreferences.${prefName}\` to \`${String(spec.goodValue)}\``,
                line,
              });
            }
          }
        }
      }

      if (ctorName === 'FusesPlugin') {
        const firstArg = node.arguments[0];
        if (firstArg?.type === 'ObjectExpression') {
          inspectFusesObject(firstArg);
        }
      }
    }

    // 2. flipFuses(..., { ... }) and onHeadersReceived CSP
    if (node.type === 'CallExpression') {
      const methodName = getCalleeMethodName(node.callee);

      if (methodName === 'flipFuses') {
        const fuseObj = node.arguments.find(
          (arg): arg is TSESTree.ObjectExpression => arg.type === 'ObjectExpression',
        );
        if (fuseObj) inspectFusesObject(fuseObj);
      }

      if (methodName === 'onHeadersReceived') {
        walkAst(node, (inner) => {
          if (inner.type !== 'Property') return;
          const keyName = getPropertyName(inner.key, inner.computed);
          if (!keyName || keyName.toLowerCase() !== 'content-security-policy') return;

          const candidates: TSESTree.Node[] = [];
          if (inner.value.type === 'ArrayExpression') {
            for (const el of inner.value.elements) {
              if (el && el.type !== 'SpreadElement') candidates.push(el);
            }
          } else {
            candidates.push(inner.value);
          }

          for (const candidate of candidates) {
            let value: string | null = null;
            if (candidate.type === 'Literal' && typeof candidate.value === 'string') {
              value = candidate.value;
            } else if (candidate.type === 'TemplateLiteral' && candidate.expressions.length === 0) {
              value = candidate.quasis.map((q) => q.value.cooked ?? q.value.raw).join('');
            }
            if (value === null) continue;

            const line = candidate.loc.start.line;
            if (isRuleSuppressed('csp-unsafe-inline-script', line, ignores, config) && ignores.lineRules.get(line) === null) {
              continue;
            }

            const fixed = fixCsp(value);
            if (!fixed.changed) continue;

            const rawSlice = content.slice(candidate.range[0], candidate.range[1]);
            edits.push({
              start: candidate.range[0],
              end: candidate.range[1],
              replacement: formatStringLiteralLikeOriginal(rawSlice, fixed.fixed),
              ruleId: 'csp-autofix',
              description: `Hardened CSP header (${fixed.actions.join('; ')})`,
              line,
            });
          }
        });
      }
    }
  });

  return edits;
}

function isHtmlElement(node: HtmlNode): node is HtmlElement {
  return 'tagName' in node && 'attrs' in node;
}

function collectHtmlEdits(
  content: string,
  ignores: InlineIgnoreMap,
  config?: FortiCodeConfig,
): TextEdit[] {
  const edits: TextEdit[] = [];
  const doc = parseHtml(content, { sourceCodeLocationInfo: true });

  function visit(node: HtmlNode): void {
    if (isHtmlElement(node)) {
      const tag = node.tagName.toLowerCase();
      const loc = node.sourceCodeLocation;

      // 1. <meta http-equiv="Content-Security-Policy" content="...">
      if (tag === 'meta') {
        const httpEquiv = node.attrs.find((a) => a.name.toLowerCase() === 'http-equiv')?.value.trim().toLowerCase();
        const contentAttr = node.attrs.find((a) => a.name.toLowerCase() === 'content');
        const contentLoc = loc?.attrs?.content;

        if (httpEquiv === 'content-security-policy' && contentAttr && contentLoc) {
          const line = contentLoc.startLine;
          const suppressedAll = ignores.disableAllFile || ignores.lineRules.get(line) === null;
          if (!suppressedAll) {
            const fixed = fixCsp(contentAttr.value);
            if (fixed.changed) {
              const rawAttr = content.slice(contentLoc.startOffset, contentLoc.endOffset);
              const quoteChar = rawAttr.includes('="') ? '"' : rawAttr.includes("='") ? "'" : '"';
              const escaped =
                quoteChar === '"'
                  ? fixed.fixed.replace(/"/g, '&quot;')
                  : fixed.fixed.replace(/'/g, '&#39;');
              edits.push({
                start: contentLoc.startOffset,
                end: contentLoc.endOffset,
                replacement: `content=${quoteChar}${escaped}${quoteChar}`,
                ruleId: 'csp-autofix',
                description: `Hardened HTML meta CSP (${fixed.actions.join('; ')})`,
                line,
              });
            }
          }
        }
      }

      // 2. Insecure <webview> attributes
      if (tag === 'webview') {
        for (const attr of node.attrs) {
          const attrName = attr.name.toLowerCase();
          if (!INSECURE_WEBVIEW_ATTRS.has(attrName)) continue;
          const valLower = attr.value.trim().toLowerCase();
          if (valLower === 'false' || valLower === 'off' || valLower === 'no') continue;

          const attrLoc = loc?.attrs?.[attrName];
          if (!attrLoc) continue;
          const line = attrLoc.startLine;
          if (isRuleSuppressed('html-webview-insecure', line, ignores, config)) continue;

          // Include a leading space if present so removal leaves clean markup
          const start = attrLoc.startOffset > 0 && content[attrLoc.startOffset - 1] === ' '
            ? attrLoc.startOffset - 1
            : attrLoc.startOffset;

          edits.push({
            start,
            end: attrLoc.endOffset,
            replacement: '',
            ruleId: 'html-webview-insecure',
            description: `Removed insecure attribute "${attr.name}" from <webview>`,
            line,
          });
        }
      }
    }

    if ('childNodes' in node && Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) {
        visit(child);
      }
    }
  }

  visit(doc);
  return edits;
}

/**
 * Apply safe deterministic autofixes to a single file's text content in memory.
 */
export function fixFileContent(
  content: string,
  filePath: string,
  config?: FortiCodeConfig,
): FileFixResult {
  const ext = path.extname(filePath).toLowerCase();
  const ignores = parseInlineIgnores(content);

  let edits: TextEdit[] = [];
  if (HTML_EXTENSIONS.has(ext)) {
    edits = collectHtmlEdits(content, ignores, config);
  } else if (CODE_EXTENSIONS.has(ext)) {
    edits = collectAstEdits(content, filePath, ignores, config);
  }

  if (edits.length === 0) {
    return { content, changed: false, fixes: [] };
  }

  const nextContent = applyEdits(content, edits);
  const fixes: AppliedFix[] = edits
    .sort((a, b) => (a.line ?? 0) - (b.line ?? 0))
    .map((e) => ({
      file: filePath,
      ruleId: e.ruleId,
      description: e.description,
      line: e.line,
    }));

  return {
    content: nextContent,
    changed: nextContent !== content,
    fixes,
  };
}

function shouldIgnorePath(relPath: string, entryName: string, extraIgnores: Set<string>): boolean {
  if (DEFAULT_IGNORED_DIRS.has(entryName)) return true;
  if (extraIgnores.has(entryName)) return true;
  const normalized = relPath.split(path.sep).join('/');
  for (const pattern of extraIgnores) {
    const clean = pattern.replace(/^\/+|\/+$/g, '');
    if (!clean) continue;
    if (normalized === clean || normalized.startsWith(`${clean}/`)) return true;
  }
  return false;
}

async function collectFixableFiles(rootDir: string, extraIgnores: Set<string>): Promise<string[]> {
  const results: string[] = [];
  async function walkDir(currentDir: string): Promise<void> {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(rootDir, fullPath);
      if (shouldIgnorePath(relPath, entry.name, extraIgnores)) continue;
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

/**
 * Apply safe deterministic autofixes across a file or project directory.
 */
export async function fixTarget(targetPath: string, options: FixOptions = {}): Promise<FixReport> {
  const resolvedTarget = path.resolve(targetPath);
  const stat = await fs.stat(resolvedTarget);
  const rootDir = stat.isFile() ? path.dirname(resolvedTarget) : resolvedTarget;

  const loaded = options.config
    ? { config: options.config }
    : await loadConfig(rootDir, options.configPath);
  const mergedIgnores = new Set([...(loaded.config.ignore ?? []), ...(options.ignore ?? [])]);

  const files = stat.isFile() ? [resolvedTarget] : await collectFixableFiles(rootDir, mergedIgnores);
  const dryRun = options.dryRun ?? false;

  const allFixes: AppliedFix[] = [];
  let filesModified = 0;

  for (const file of files) {
    const relFile = path.relative(rootDir, file).split(path.sep).join('/');
    const original = await fs.readFile(file, 'utf8');
    const result = fixFileContent(original, relFile, loaded.config);
    if (result.changed) {
      filesModified += 1;
      allFixes.push(...result.fixes);
      if (!dryRun) {
        await fs.writeFile(file, result.content, 'utf8');
      }
    }
  }

  return {
    target: targetPath,
    dryRun,
    filesChecked: files.length,
    filesModified,
    totalFixes: allFixes.length,
    fixes: allFixes,
  };
}
