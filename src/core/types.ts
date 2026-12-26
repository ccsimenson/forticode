export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export const SEVERITY_ORDER: Record<Severity, number> = {
  critical: 5,
  high: 4,
  medium: 3,
  low: 2,
  info: 1,
};

export type FindingCategory = 'csp' | 'html' | 'electron' | 'ipc' | 'fuses';

export interface SourceLocation {
  /** Workspace-relative or logical file path */
  file: string;
  /** 1-based line number */
  line?: number;
  /** 1-based column number */
  column?: number;
}

export interface RuleDefinition {
  id: string;
  title: string;
  severity: Severity;
  category: FindingCategory;
  description: string;
  remediation: string;
  docsUrl: string;
}

export interface Finding {
  ruleId: string;
  severity: Severity;
  category: FindingCategory;
  message: string;
  remediation: string;
  location: SourceLocation;
  snippet?: string;
}

export interface ScanSummary {
  total: number;
  bySeverity: Record<Severity, number>;
  filesScanned: number;
  cspSourcesFound: number;
  isElectronProject: boolean;
}

export interface ScanReport {
  tool: {
    name: string;
    version: string;
  };
  target: string;
  timestamp: string;
  findings: Finding[];
  summary: ScanSummary;
}

export interface ScanOptions {
  /** Additional directory names or relative path prefixes to ignore */
  ignore?: string[];
  /** Allow localhost/127.0.0.1 HTTP origins in CSP without flagging insecure HTTP */
  allowDevLocalhost?: boolean;
  /** Explicit path to a .forticoderc / forticode.config.json file */
  configPath?: string;
  /** Skip automatic .forticoderc discovery */
  noConfig?: boolean;
  /** Per-rule overrides ('off' or custom Severity) */
  rules?: Record<string, 'off' | Severity>;
}

export interface ParsedCspDirective {
  name: string;
  values: string[];
  raw: string;
}

export interface ParsedCsp {
  raw: string;
  directives: Map<string, string[]>;
  orderedDirectives: ParsedCspDirective[];
  duplicates: string[];
  empty: boolean;
}

export type CspPreset = 'strict' | 'vite' | 'react';
export type CspOutputFormat = 'raw' | 'meta' | 'header';

export interface CspGenerateOptions {
  preset?: CspPreset;
  connectSrc?: string[];
  imgSrc?: string[];
  customProtocol?: string;
}
