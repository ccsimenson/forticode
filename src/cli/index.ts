#!/usr/bin/env node
import { promises as fs, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  analyzeCsp,
  fixCsp,
  fixTarget,
  formatCspSnippet,
  formatJsonReport,
  formatSarifReport,
  formatTextReport,
  generateBaselineCsp,
  loadConfig,
  scanTarget,
  SEVERITY_ORDER,
  TOOL_NAME,
  TOOL_VERSION,
  type CspOutputFormat,
  type CspPreset,
  type Finding,
  type ScanReport,
  type Severity,
} from '../core/index.js';

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const DEFAULT_IO: CliIo = {
  stdout: (text) => process.stdout.write(`${text}\n`),
  stderr: (text) => process.stderr.write(`${text}\n`),
};

const VALID_REPORT_FORMATS = new Set(['text', 'json', 'sarif']);
const VALID_FAIL_ON = new Set(['critical', 'high', 'medium', 'low', 'info', 'none']);
const VALID_PRESETS = new Set<CspPreset>(['strict', 'vite', 'react']);
const VALID_CSP_FORMATS = new Set<CspOutputFormat>(['raw', 'meta', 'header']);

function getHelpText(): string {
  return `FortiCode v${TOOL_VERSION} — Electron security & Content Security Policy (CSP) auditor

Usage:
  forticode scan [target] [options]        Scan an Electron project directory or file
  forticode csp check <policy> [options]   Validate a Content-Security-Policy string
  forticode csp fix <policy> [options]     Harden a Content-Security-Policy string
  forticode csp init [options]             Generate a secure Electron baseline CSP

Scan options:
  -f, --format <text|json|sarif>           Output format (default: text)
      --fail-on <severity|none>            Exit 1 at or above severity: critical|high|medium|low|info|none (default: high)
  -o, --output <file>                      Write report output to a file
  -c, --config <file>                      Path to .forticoderc / forticode.config.json
      --no-config                          Disable automatic config file discovery
      --fix                                Apply safe deterministic autofixes before reporting
      --dry-run                            Preview autofixes without modifying files (with --fix)
      --ignore <path>                      Ignore directory name or relative path (repeatable)
      --allow-dev-localhost                Allow http://localhost origins in CSP without warning
      --no-color                           Disable ANSI color output

CSP init / fix options:
      --preset <strict|vite|react>         Baseline preset for init (default: strict)
  -f, --format <raw|meta|header>           Output snippet format (default: raw)
      --protocol <scheme>                  Custom Electron protocol to allow (init only, e.g. app)
      --connect-src <origin>               Additional allowed connect-src origin (init only, repeatable)

General options:
  -h, --help                               Show help
  -v, --version                            Show version
`;
}

function shouldFail(findings: Finding[], failOn: string): boolean {
  if (failOn === 'none') return false;
  const threshold = SEVERITY_ORDER[failOn as Severity];
  return findings.some((f) => SEVERITY_ORDER[f.severity] >= threshold);
}

function formatReport(report: ScanReport, format: string, noColor: boolean): string {
  switch (format) {
    case 'json':
      return formatJsonReport(report);
    case 'sarif':
      return formatSarifReport(report);
    case 'text':
    default:
      return formatTextReport(report, { color: noColor ? false : undefined });
  }
}

async function handleScan(args: string[], io: CliIo): Promise<number> {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    options: {
      format: { type: 'string', short: 'f', default: 'text' },
      'fail-on': { type: 'string' },
      output: { type: 'string', short: 'o' },
      config: { type: 'string', short: 'c' },
      'no-config': { type: 'boolean', default: false },
      fix: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      ignore: { type: 'string', multiple: true },
      'allow-dev-localhost': { type: 'boolean' },
      'no-color': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (parsed.values.help) {
    io.stdout(getHelpText());
    return 0;
  }

  const format = parsed.values.format ?? 'text';
  if (!VALID_REPORT_FORMATS.has(format)) {
    io.stderr(`Error: Invalid --format "${format}". Expected text, json, or sarif.`);
    return 2;
  }

  const target = parsed.positionals[0] ?? '.';
  const resolvedTarget = path.resolve(target);
  const stat = await fs.stat(resolvedTarget);
  const rootDir = stat.isFile() ? path.dirname(resolvedTarget) : resolvedTarget;

  const loaded = parsed.values['no-config']
    ? { config: {} }
    : await loadConfig(rootDir, parsed.values.config);

  const failOn = parsed.values['fail-on'] ?? loaded.config.failOn ?? 'high';
  if (!VALID_FAIL_ON.has(failOn)) {
    io.stderr(`Error: Invalid --fail-on "${failOn}". Expected critical, high, medium, low, info, or none.`);
    return 2;
  }

  if (parsed.values.fix) {
    const fixReport = await fixTarget(target, {
      dryRun: parsed.values['dry-run'] ?? false,
      ignore: parsed.values.ignore,
      config: loaded.config,
    });
    const modeLabel = fixReport.dryRun ? 'Dry-run:' : 'Fixed:';
    io.stderr(
      `${modeLabel} ${fixReport.totalFixes} fix(es) across ${fixReport.filesModified} file(s).`,
    );
    for (const applied of fixReport.fixes) {
      const loc = applied.line !== undefined ? `${applied.file}:${applied.line}` : applied.file;
      io.stderr(`  - ${loc}: ${applied.description}`);
    }
  }

  const report = await scanTarget(target, {
    ignore: parsed.values.ignore,
    allowDevLocalhost: parsed.values['allow-dev-localhost'],
    configPath: parsed.values.config,
    noConfig: parsed.values['no-config'],
  });

  const rendered = formatReport(report, format, parsed.values['no-color'] ?? false);

  if (parsed.values.output) {
    const outPath = path.resolve(parsed.values.output);
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, `${rendered}\n`, 'utf8');
    io.stderr(`Report written to ${parsed.values.output}`);
  } else {
    io.stdout(rendered);
  }

  return shouldFail(report.findings, failOn) ? 1 : 0;
}

async function handleCspCheck(args: string[], io: CliIo): Promise<number> {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    options: {
      format: { type: 'string', short: 'f', default: 'text' },
      'fail-on': { type: 'string', default: 'high' },
      'allow-dev-localhost': { type: 'boolean', default: false },
      'no-color': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (parsed.values.help) {
    io.stdout(getHelpText());
    return 0;
  }

  const policy = parsed.positionals.join(' ').trim();
  if (!policy) {
    io.stderr('Error: Provide a CSP string to validate. Example: forticode csp check "default-src \'self\'"');
    return 2;
  }

  const format = parsed.values.format ?? 'text';
  if (!VALID_REPORT_FORMATS.has(format)) {
    io.stderr(`Error: Invalid --format "${format}". Expected text, json, or sarif.`);
    return 2;
  }

  const failOn = parsed.values['fail-on'] ?? 'high';
  if (!VALID_FAIL_ON.has(failOn)) {
    io.stderr(`Error: Invalid --fail-on "${failOn}". Expected critical, high, medium, low, info, or none.`);
    return 2;
  }

  const findings = analyzeCsp(policy, {
    location: { file: '<inline-csp>' },
    allowDevLocalhost: parsed.values['allow-dev-localhost'],
  });

  const bySeverity: Record<Severity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
  };
  for (const f of findings) bySeverity[f.severity] += 1;

  const report: ScanReport = {
    tool: { name: TOOL_NAME, version: TOOL_VERSION },
    target: '<inline-csp>',
    timestamp: new Date().toISOString(),
    findings,
    summary: {
      total: findings.length,
      bySeverity,
      filesScanned: 1,
      cspSourcesFound: 1,
      isElectronProject: true,
    },
  };

  io.stdout(formatReport(report, format, parsed.values['no-color'] ?? false));
  return shouldFail(findings, failOn) ? 1 : 0;
}

function handleCspFix(args: string[], io: CliIo): number {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    options: {
      format: { type: 'string', short: 'f', default: 'raw' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (parsed.values.help) {
    io.stdout(getHelpText());
    return 0;
  }

  const policy = parsed.positionals.join(' ').trim();
  if (!policy) {
    io.stderr('Error: Provide a CSP string to harden. Example: forticode csp fix "default-src * \'unsafe-inline\'"');
    return 2;
  }

  const format = (parsed.values.format ?? 'raw') as CspOutputFormat;
  if (!VALID_CSP_FORMATS.has(format)) {
    io.stderr(`Error: Invalid --format "${format}". Expected raw, meta, or header.`);
    return 2;
  }

  const result = fixCsp(policy);
  if (result.changed) {
    for (const action of result.actions) {
      io.stderr(`Fixed: ${action}`);
    }
  }
  io.stdout(formatCspSnippet(result.fixed, format));
  return 0;
}

function handleCspInit(args: string[], io: CliIo): number {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    options: {
      preset: { type: 'string', default: 'strict' },
      format: { type: 'string', short: 'f', default: 'raw' },
      protocol: { type: 'string' },
      'connect-src': { type: 'string', multiple: true },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (parsed.values.help) {
    io.stdout(getHelpText());
    return 0;
  }

  const preset = (parsed.values.preset ?? 'strict') as CspPreset;
  if (!VALID_PRESETS.has(preset)) {
    io.stderr(`Error: Invalid --preset "${preset}". Expected strict, vite, or react.`);
    return 2;
  }

  const format = (parsed.values.format ?? 'raw') as CspOutputFormat;
  if (!VALID_CSP_FORMATS.has(format)) {
    io.stderr(`Error: Invalid --format "${format}". Expected raw, meta, or header.`);
    return 2;
  }

  const policy = generateBaselineCsp({
    preset,
    customProtocol: parsed.values.protocol,
    connectSrc: parsed.values['connect-src'],
  });

  io.stdout(formatCspSnippet(policy, format));
  return 0;
}

export async function runCli(argv: string[], io: CliIo = DEFAULT_IO): Promise<number> {
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help' || argv[0] === 'help') {
    io.stdout(getHelpText());
    return 0;
  }

  if (argv[0] === '-v' || argv[0] === '--version') {
    io.stdout(`${TOOL_NAME} v${TOOL_VERSION}`);
    return 0;
  }

  const [cmd, sub, ...rest] = argv;

  try {
    if (cmd === 'scan') {
      return await handleScan(argv.slice(1), io);
    }

    if (cmd === 'csp') {
      if (sub === 'check') {
        return await handleCspCheck(rest, io);
      }
      if (sub === 'fix') {
        return handleCspFix(rest, io);
      }
      if (sub === 'init') {
        return handleCspInit(rest, io);
      }
      io.stderr(`Error: Unknown csp subcommand "${sub ?? ''}". Expected "check", "fix", or "init".`);
      return 2;
    }

    io.stderr(`Error: Unknown command "${cmd}". Run "forticode --help" for usage.`);
    return 2;
  } catch (err) {
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
}

function resolveReal(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  resolveReal(process.argv[1]) === resolveReal(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
