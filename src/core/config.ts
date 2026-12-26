import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Severity } from './types.js';

export type RuleSetting = 'off' | Severity;

export interface FortiCodeConfig {
  /** Directory names or relative paths to ignore */
  ignore?: string[];
  /** Allow http://localhost origins in CSP without warning */
  allowDevLocalhost?: boolean;
  /** Default failure threshold for CLI scans */
  failOn?: Severity | 'none';
  /** Per-rule overrides: set to 'off' to disable or a Severity to override */
  rules?: Record<string, RuleSetting>;
}

const CONFIG_FILENAMES = ['.forticoderc.json', '.forticoderc', 'forticode.config.json'];

const VALID_RULE_SETTINGS = new Set<string>(['off', 'critical', 'high', 'medium', 'low', 'info']);
const VALID_FAIL_ON = new Set<string>(['critical', 'high', 'medium', 'low', 'info', 'none']);

function validateConfig(raw: unknown, sourceLabel: string): FortiCodeConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`Invalid FortiCode config in ${sourceLabel}: expected a JSON object.`);
  }

  const obj = raw as Record<string, unknown>;
  const config: FortiCodeConfig = {};

  if (obj.ignore !== undefined) {
    if (!Array.isArray(obj.ignore) || !obj.ignore.every((v) => typeof v === 'string')) {
      throw new Error(`Invalid "ignore" in ${sourceLabel}: expected string[].`);
    }
    config.ignore = obj.ignore;
  }

  if (obj.allowDevLocalhost !== undefined) {
    if (typeof obj.allowDevLocalhost !== 'boolean') {
      throw new Error(`Invalid "allowDevLocalhost" in ${sourceLabel}: expected boolean.`);
    }
    config.allowDevLocalhost = obj.allowDevLocalhost;
  }

  if (obj.failOn !== undefined) {
    if (typeof obj.failOn !== 'string' || !VALID_FAIL_ON.has(obj.failOn)) {
      throw new Error(`Invalid "failOn" in ${sourceLabel}: expected critical|high|medium|low|info|none.`);
    }
    config.failOn = obj.failOn as Severity | 'none';
  }

  if (obj.rules !== undefined) {
    if (typeof obj.rules !== 'object' || obj.rules === null || Array.isArray(obj.rules)) {
      throw new Error(`Invalid "rules" in ${sourceLabel}: expected object mapping ruleId to "off" or severity.`);
    }
    const rules: Record<string, RuleSetting> = {};
    for (const [ruleId, setting] of Object.entries(obj.rules as Record<string, unknown>)) {
      if (typeof setting !== 'string' || !VALID_RULE_SETTINGS.has(setting)) {
        throw new Error(
          `Invalid rule setting "${String(setting)}" for "${ruleId}" in ${sourceLabel}: expected off|critical|high|medium|low|info.`,
        );
      }
      rules[ruleId] = setting as RuleSetting;
    }
    config.rules = rules;
  }

  return config;
}

export interface LoadedConfig {
  config: FortiCodeConfig;
  configPath?: string;
}

/**
 * Load `.forticoderc.json`, `.forticoderc`, `forticode.config.json`, or a `"forticode"`
 * field in `package.json` from `rootDir` (or an explicit `explicitPath`).
 */
export async function loadConfig(rootDir: string, explicitPath?: string): Promise<LoadedConfig> {
  if (explicitPath) {
    const resolved = path.resolve(explicitPath);
    const rawText = await fs.readFile(resolved, 'utf8');
    return {
      config: validateConfig(JSON.parse(rawText), explicitPath),
      configPath: resolved,
    };
  }

  for (const filename of CONFIG_FILENAMES) {
    const candidate = path.join(rootDir, filename);
    try {
      const rawText = await fs.readFile(candidate, 'utf8');
      return {
        config: validateConfig(JSON.parse(rawText), filename),
        configPath: candidate,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
  }

  // Fallback: check `"forticode"` field in package.json
  const pkgPath = path.join(rootDir, 'package.json');
  try {
    const rawPkg = await fs.readFile(pkgPath, 'utf8');
    const parsed = JSON.parse(rawPkg) as Record<string, unknown>;
    if (parsed.forticode !== undefined) {
      return {
        config: validateConfig(parsed.forticode, 'package.json#forticode'),
        configPath: pkgPath,
      };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      // Ignore malformed package.json here; non-config consumers handle it safely
    }
  }

  return { config: {} };
}
