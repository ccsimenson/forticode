import { generateBaselineCsp } from './generator.js';
import { parseCsp } from './parser.js';

export interface FixCspResult {
  original: string;
  fixed: string;
  changed: boolean;
  actions: string[];
}

const REMOVABLE_DEPRECATED = new Set([
  'block-all-mixed-content',
  'plugin-types',
  'referrer',
]);

/**
 * Safely harden a Content-Security-Policy string for Electron applications.
 * Preserves valid custom origins and non-problematic directives while removing
 * dangerous script execution keywords and adding missing baseline protections.
 */
export function fixCsp(rawPolicy: string): FixCspResult {
  const parsed = parseCsp(rawPolicy);
  const actions: string[] = [];

  if (parsed.empty) {
    const baseline = generateBaselineCsp({ preset: 'strict' });
    return {
      original: rawPolicy,
      fixed: baseline,
      changed: true,
      actions: ['Replaced empty CSP with strict Electron baseline policy'],
    };
  }

  const orderedNames: string[] = [];
  const directives = new Map<string, string[]>();

  for (const d of parsed.orderedDirectives) {
    if (directives.has(d.name)) {
      actions.push(`Removed duplicate directive "${d.name}"`);
      continue;
    }
    if (REMOVABLE_DEPRECATED.has(d.name)) {
      actions.push(`Removed deprecated directive "${d.name}"`);
      continue;
    }
    orderedNames.push(d.name);
    directives.set(d.name, [...d.values]);
  }

  // Ensure default-src exists
  if (!directives.has('default-src')) {
    orderedNames.unshift('default-src');
    directives.set('default-src', ["'none'"]);
    actions.push("Added missing `default-src 'none'`");
  }

  // Harden script-src and default-src
  for (const dirName of ['default-src', 'script-src', 'script-src-elem'] as const) {
    const values = directives.get(dirName);
    if (!values) continue;

    const lower = values.map((v) => v.toLowerCase());
    const hasNonceOrHashOrStrictDynamic = lower.some(
      (v) =>
        v === "'strict-dynamic'" ||
        v.startsWith("'nonce-") ||
        v.startsWith("'sha256-") ||
        v.startsWith("'sha384-") ||
        v.startsWith("'sha512-"),
    );

    const nextValues: string[] = [];
    let replacedWildcard = false;

    for (const val of values) {
      const low = val.toLowerCase();
      if (low === "'unsafe-eval'") {
        actions.push(`Removed 'unsafe-eval' from "${dirName}"`);
        continue;
      }
      if (low === "'unsafe-inline'" && !hasNonceOrHashOrStrictDynamic) {
        actions.push(`Removed 'unsafe-inline' from "${dirName}"`);
        continue;
      }
      if (low === '*' || low === 'http:' || low === 'https:' || low === 'data:' || low === 'blob:') {
        replacedWildcard = true;
        actions.push(`Removed overly broad source "${val}" from "${dirName}"`);
        continue;
      }
      nextValues.push(val);
    }

    if (nextValues.length === 0) {
      nextValues.push("'self'");
      if (!replacedWildcard) {
        actions.push(`Set "${dirName}" fallback to 'self'`);
      }
    }

    directives.set(dirName, nextValues);
  }

  // Ensure object-src 'none' (unless default-src is already 'none')
  const defaultSrc = directives.get('default-src') ?? [];
  const defaultIsNone = defaultSrc.length === 1 && defaultSrc[0]?.toLowerCase() === "'none'";
  const objectSrc = directives.get('object-src');

  if (!objectSrc && !defaultIsNone) {
    orderedNames.push('object-src');
    directives.set('object-src', ["'none'"]);
    actions.push("Added `object-src 'none'`");
  } else if (objectSrc && !(objectSrc.length === 1 && objectSrc[0]?.toLowerCase() === "'none'")) {
    directives.set('object-src', ["'none'"]);
    actions.push("Restricted `object-src` to `'none'`");
  }

  // Ensure base-uri
  if (!directives.has('base-uri')) {
    orderedNames.push('base-uri');
    directives.set('base-uri', ["'self'"]);
    actions.push("Added `base-uri 'self'`");
  }

  const fixed = orderedNames
    .map((name) => {
      const vals = directives.get(name) ?? [];
      return vals.length > 0 ? `${name} ${vals.join(' ')}` : name;
    })
    .join('; ');

  return {
    original: rawPolicy,
    fixed,
    changed: actions.length > 0 && fixed !== rawPolicy.trim(),
    actions,
  };
}
