import { getRule } from '../rules.js';
import type { Finding, SourceLocation } from '../types.js';
import { parseCsp } from './parser.js';

export interface AnalyzeCspOptions {
  location?: SourceLocation;
  allowDevLocalhost?: boolean;
}

const DEPRECATED_DIRECTIVES = new Set([
  'block-all-mixed-content',
  'plugin-types',
  'referrer',
  'report-uri',
]);

const SENSITIVE_WILDCARD_DIRECTIVES = new Set([
  'default-src',
  'script-src',
  'script-src-elem',
  'object-src',
  'worker-src',
]);

function makeFinding(
  ruleId: string,
  message: string,
  location: SourceLocation,
  snippet?: string,
): Finding {
  const rule = getRule(ruleId);
  return {
    ruleId: rule.id,
    severity: rule.severity,
    category: rule.category,
    message,
    remediation: rule.remediation,
    location,
    snippet,
  };
}

function isLocalhostHttp(source: string): boolean {
  return /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(\/|$)/i.test(source);
}

/**
 * Analyze a Content-Security-Policy string for Electron-relevant security weaknesses.
 */
export function analyzeCsp(rawPolicy: string, options: AnalyzeCspOptions = {}): Finding[] {
  const location: SourceLocation = options.location ?? { file: '<csp>' };
  const allowDevLocalhost = options.allowDevLocalhost ?? false;
  const parsed = parseCsp(rawPolicy);
  const findings: Finding[] = [];

  if (parsed.empty) {
    findings.push(
      makeFinding('csp-empty', 'Content-Security-Policy is empty and provides no protection.', location, rawPolicy),
    );
    return findings;
  }

  // 1. Duplicate directives
  for (const dup of parsed.duplicates) {
    findings.push(
      makeFinding(
        'csp-duplicate-directive',
        `Duplicate CSP directive "${dup}" detected; browsers ignore occurrences after the first.`,
        location,
        dup,
      ),
    );
  }

  // 2. Deprecated directives
  for (const dir of parsed.directives.keys()) {
    if (DEPRECATED_DIRECTIVES.has(dir)) {
      findings.push(
        makeFinding(
          'csp-deprecated-directive',
          `Directive "${dir}" is deprecated in modern Chromium/Electron.`,
          location,
          dir,
        ),
      );
    }
  }

  const defaultSrc = parsed.directives.get('default-src');
  const scriptSrc = parsed.directives.get('script-src');
  const effectiveScriptSrc = scriptSrc ?? defaultSrc;
  const effectiveScriptDirective = scriptSrc ? 'script-src' : 'default-src';

  // 3. Missing default-src
  if (!defaultSrc) {
    findings.push(
      makeFinding(
        'csp-missing-default-src',
        'Policy does not define a `default-src` fallback directive.',
        location,
      ),
    );
  }

  // 4. Script-src checks ('unsafe-inline', 'unsafe-eval')
  if (effectiveScriptSrc) {
    const normalized = effectiveScriptSrc.map((v) => v.toLowerCase());
    const hasStrictDynamic = normalized.includes("'strict-dynamic'");
    const hasNonceOrHash = normalized.some((v) => v.startsWith("'nonce-") || v.startsWith("'sha256-") || v.startsWith("'sha384-") || v.startsWith("'sha512-"));

    // Per CSP3, 'unsafe-inline' is ignored when a nonce/hash or 'strict-dynamic' is present,
    // but in Electron apps it is still better removed unless intentionally for legacy fallback.
    if (normalized.includes("'unsafe-inline'") && !hasNonceOrHash && !hasStrictDynamic) {
      findings.push(
        makeFinding(
          'csp-unsafe-inline-script',
          `Directive "${effectiveScriptDirective}" allows 'unsafe-inline', permitting arbitrary inline script execution.`,
          location,
          `${effectiveScriptDirective} ${effectiveScriptSrc.join(' ')}`,
        ),
      );
    }

    if (normalized.includes("'unsafe-eval'")) {
      findings.push(
        makeFinding(
          'csp-unsafe-eval',
          `Directive "${effectiveScriptDirective}" allows 'unsafe-eval', enabling dynamic code execution via eval()/Function().`,
          location,
          `${effectiveScriptDirective} ${effectiveScriptSrc.join(' ')}`,
        ),
      );
    }
  }

  // 5. Wildcard / overly broad schemes in sensitive directives
  for (const [directive, values] of parsed.directives.entries()) {
    if (!SENSITIVE_WILDCARD_DIRECTIVES.has(directive)) continue;
    for (const val of values) {
      const lower = val.toLowerCase();
      if (lower === '*' || lower === 'http:' || lower === 'https:' || lower === 'data:' || lower === 'blob:') {
        findings.push(
          makeFinding(
            'csp-wildcard-source',
            `Directive "${directive}" uses overly broad source "${val}", which can allow loading untrusted code.`,
            location,
            `${directive} ${values.join(' ')}`,
          ),
        );
      }
    }
  }

  // 6. Plaintext HTTP sources across any directive
  for (const [directive, values] of parsed.directives.entries()) {
    for (const val of values) {
      const lower = val.toLowerCase();
      if (lower.startsWith('http://')) {
        if (allowDevLocalhost && isLocalhostHttp(lower)) continue;
        findings.push(
          makeFinding(
            'csp-insecure-http',
            `Directive "${directive}" permits plaintext HTTP origin "${val}".`,
            location,
            `${directive} ${val}`,
          ),
        );
      }
    }
  }

  // 7. Missing object-src 'none' (unless default-src is already 'none')
  const objectSrc = parsed.directives.get('object-src');
  const defaultIsNone =
    defaultSrc !== undefined &&
    defaultSrc.length === 1 &&
    defaultSrc[0]?.toLowerCase() === "'none'";

  if (!objectSrc && !defaultIsNone) {
    findings.push(
      makeFinding(
        'csp-missing-object-src',
        "Policy does not restrict `object-src` to `'none'` (and `default-src` is not `'none'`).",
        location,
      ),
    );
  } else if (objectSrc && !(objectSrc.length === 1 && objectSrc[0]?.toLowerCase() === "'none'")) {
    findings.push(
      makeFinding(
        'csp-missing-object-src',
        `Directive "object-src" is set to "${objectSrc.join(' ')}" instead of "'none'".`,
        location,
        `object-src ${objectSrc.join(' ')}`,
      ),
    );
  }

  // 8. Missing base-uri
  const baseUri = parsed.directives.get('base-uri');
  if (!baseUri) {
    findings.push(
      makeFinding(
        'csp-missing-base-uri',
        "Policy does not define `base-uri` (recommended: `base-uri 'self'` or `base-uri 'none'`).",
        location,
      ),
    );
  }

  // 9. Low-severity style-src 'unsafe-inline'
  const styleSrc = parsed.directives.get('style-src');
  if (styleSrc && styleSrc.some((v) => v.toLowerCase() === "'unsafe-inline'")) {
    findings.push(
      makeFinding(
        'csp-unsafe-inline-style',
        "Directive \"style-src\" allows 'unsafe-inline'. Prefer external stylesheets or hashes where practical.",
        location,
        `style-src ${styleSrc.join(' ')}`,
      ),
    );
  }

  return findings;
}
