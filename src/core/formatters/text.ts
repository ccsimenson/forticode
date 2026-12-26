import type { Finding, ScanReport, Severity } from '../types.js';

export interface TextFormatOptions {
  color?: boolean;
}

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  brightRed: '\x1b[91m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  gray: '\x1b[90m',
};

function style(text: string, code: string, enabled: boolean): string {
  return enabled ? `${code}${text}${ANSI.reset}` : text;
}

function severityBadge(severity: Severity, color: boolean): string {
  const label = severity.toUpperCase().padEnd(8);
  switch (severity) {
    case 'critical':
      return style(label, `${ANSI.bold}${ANSI.brightRed}`, color);
    case 'high':
      return style(label, `${ANSI.bold}${ANSI.red}`, color);
    case 'medium':
      return style(label, `${ANSI.bold}${ANSI.yellow}`, color);
    case 'low':
      return style(label, ANSI.cyan, color);
    case 'info':
      return style(label, ANSI.gray, color);
  }
}

function formatLocation(finding: Finding): string {
  const { file, line, column } = finding.location;
  if (line !== undefined && column !== undefined) return `${file}:${line}:${column}`;
  if (line !== undefined) return `${file}:${line}`;
  return file;
}

/**
 * Format a FortiCode ScanReport as human-readable terminal output.
 */
export function formatTextReport(report: ScanReport, options: TextFormatOptions = {}): string {
  const color = options.color ?? (process.stdout.isTTY && !process.env.NO_COLOR);
  const lines: string[] = [];

  lines.push(
    `${style('FortiCode', ANSI.bold, color)} ${style(`v${report.tool.version}`, ANSI.dim, color)} — scanned ${report.summary.filesScanned} file(s) in ${report.target}`,
  );
  lines.push('');

  if (report.findings.length === 0) {
    lines.push(style('No security issues found.', `${ANSI.bold}${ANSI.green}`, color));
    return lines.join('\n');
  }

  for (const finding of report.findings) {
    const loc = style(formatLocation(finding), ANSI.bold, color);
    const badge = severityBadge(finding.severity, color);
    const rule = style(`[${finding.ruleId}]`, ANSI.dim, color);

    lines.push(`${badge} ${loc} ${rule}`);
    lines.push(`  ${finding.message}`);
    if (finding.snippet) {
      lines.push(`  ${style('Code:', ANSI.dim, color)} ${finding.snippet}`);
    }
    lines.push(`  ${style('Fix: ', ANSI.dim, color)} ${finding.remediation}`);
    lines.push('');
  }

  const { bySeverity, total, cspSourcesFound } = report.summary;
  const breakdown = (['critical', 'high', 'medium', 'low', 'info'] as Severity[])
    .filter((s) => bySeverity[s] > 0)
    .map((s) => `${bySeverity[s]} ${s}`)
    .join(', ');

  lines.push(
    `${style('Summary:', ANSI.bold, color)} ${total} finding(s) (${breakdown}) | CSP sources detected: ${cspSourcesFound}`,
  );

  return lines.join('\n');
}
