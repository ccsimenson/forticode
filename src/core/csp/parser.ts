import type { ParsedCsp, ParsedCspDirective } from '../types.js';

/**
 * Parse a Content-Security-Policy string according to the W3C CSP3 grammar.
 * Duplicate directives are recorded while preserving the first occurrence's
 * effective values (matching browser behavior).
 */
export function parseCsp(rawPolicy: string): ParsedCsp {
  const directives = new Map<string, string[]>();
  const orderedDirectives: ParsedCspDirective[] = [];
  const duplicates: string[] = [];

  const segments = rawPolicy.split(';');
  for (const segment of segments) {
    const trimmed = segment.trim();
    if (!trimmed) continue;

    const tokens = trimmed.split(/\s+/);
    const nameToken = tokens[0];
    if (!nameToken) continue;

    const name = nameToken.toLowerCase();
    const values = tokens.slice(1);

    orderedDirectives.push({
      name,
      values,
      raw: trimmed,
    });

    if (directives.has(name)) {
      if (!duplicates.includes(name)) {
        duplicates.push(name);
      }
      // Per CSP spec, browsers ignore duplicate directives after the first.
      continue;
    }

    directives.set(name, values);
  }

  return {
    raw: rawPolicy,
    directives,
    orderedDirectives,
    duplicates,
    empty: directives.size === 0,
  };
}
