import type { Finding } from './types.js';

export interface InlineIgnoreMap {
  /** Suppresses all rules for the entire file */
  disableAllFile: boolean;
  /** Specific rule IDs suppressed for the entire file */
  fileRules: Set<string>;
  /** Map of 1-based line number -> null (suppress all rules) or Set of rule IDs */
  lineRules: Map<number, Set<string> | null>;
}

const DIRECTIVE_REGEX =
  /(?:\/\/|\/\*|<!--)\s*forticode-disable(?:-(next-line|line|file))?(?:\s+([a-z0-9,\s-]+?))?\s*(?:\*\/|-->|$)/gi;

function parseRuleList(rawList: string | undefined): Set<string> | null {
  if (!rawList) return null;
  // Strip optional trailing explanation after `--` (e.g. `forticode-disable-next-line rule-a -- reason`)
  const beforeReason = rawList.split('--')[0]?.trim() ?? '';
  if (!beforeReason) return null;
  const ids = beforeReason
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => /^[a-z][a-z0-9-]*$/.test(s));
  return ids.length > 0 ? new Set(ids) : null;
}

function addLineSuppression(
  map: Map<number, Set<string> | null>,
  line: number,
  rules: Set<string> | null,
): void {
  if (rules === null) {
    map.set(line, null);
    return;
  }
  const existing = map.get(line);
  if (existing === null) return; // Already suppressing all rules on this line
  if (!existing) {
    map.set(line, new Set(rules));
  } else {
    for (const r of rules) existing.add(r);
  }
}

/**
 * Parse inline suppression directives from JS/TS (`//`, `/* *\/`) or HTML (`<!-- -->`) comments.
 *
 * Supported directives:
 * - `forticode-disable-next-line [rule-id, ...]`
 * - `forticode-disable-line [rule-id, ...]`
 * - `forticode-disable-file [rule-id, ...]` (or `forticode-disable [rule-id, ...]`)
 */
export function parseInlineIgnores(content: string): InlineIgnoreMap {
  const result: InlineIgnoreMap = {
    disableAllFile: false,
    fileRules: new Set<string>(),
    lineRules: new Map<number, Set<string> | null>(),
  };

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const lineText = lines[i] ?? '';
    DIRECTIVE_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = DIRECTIVE_REGEX.exec(lineText)) !== null) {
      const scope = (match[1] ?? 'file').toLowerCase();
      const rules = parseRuleList(match[2]);

      if (scope === 'next-line') {
        addLineSuppression(result.lineRules, lineNum + 1, rules);
      } else if (scope === 'line') {
        addLineSuppression(result.lineRules, lineNum, rules);
      } else {
        if (rules === null) {
          result.disableAllFile = true;
        } else {
          for (const r of rules) result.fileRules.add(r);
        }
      }
    }
  }

  return result;
}

/**
 * Filter a list of findings for a single file against its parsed inline suppression comments.
 */
export function filterInlineIgnoredFindings(findings: Finding[], ignores: InlineIgnoreMap): Finding[] {
  if (ignores.disableAllFile) return [];

  return findings.filter((finding) => {
    const ruleId = finding.ruleId.toLowerCase();
    if (ignores.fileRules.has(ruleId)) return false;

    const line = finding.location.line;
    if (line !== undefined && ignores.lineRules.has(line)) {
      const lineSet = ignores.lineRules.get(line);
      if (lineSet === null || lineSet?.has(ruleId)) {
        return false;
      }
    }
    return true;
  });
}
