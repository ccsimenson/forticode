import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { analyzeCsp, formatCspSnippet, generateBaselineCsp, parseCsp } from '../dist/index.js';

describe('CSP parser & analyzer', () => {
  it('parses directives and records duplicates while keeping first occurrence', () => {
    const parsed = parseCsp("default-src 'self'; script-src 'self'; script-src 'unsafe-inline'");
    assert.equal(parsed.empty, false);
    assert.deepEqual(parsed.duplicates, ['script-src']);
    assert.deepEqual(parsed.directives.get('script-src'), ["'self'"]);
  });

  it('passes a strict baseline Electron CSP with zero findings', () => {
    const policy = generateBaselineCsp({ preset: 'strict' });
    const findings = analyzeCsp(policy);
    assert.equal(findings.length, 0, `Expected 0 findings for strict baseline, got: ${JSON.stringify(findings)}`);
  });

  it('passes a Vite baseline Electron CSP with zero findings', () => {
    const policy = generateBaselineCsp({ preset: 'vite', customProtocol: 'app', connectSrc: ['https://api.example.com'] });
    assert.match(policy, /script-src 'self' app:/);
    assert.match(policy, /connect-src 'self' app: https:\/\/api\.example\.com/);
    const findings = analyzeCsp(policy);
    assert.equal(findings.length, 0);
  });

  it('flags unsafe-inline, unsafe-eval, wildcard, plaintext HTTP, and missing base-uri/object-src', () => {
    const findings = analyzeCsp(
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' *; connect-src http://api.example.com",
    );
    const ids = new Set(findings.map((f) => f.ruleId));
    assert.ok(ids.has('csp-missing-default-src'));
    assert.ok(ids.has('csp-unsafe-inline-script'));
    assert.ok(ids.has('csp-unsafe-eval'));
    assert.ok(ids.has('csp-wildcard-source'));
    assert.ok(ids.has('csp-insecure-http'));
    assert.ok(ids.has('csp-missing-object-src'));
    assert.ok(ids.has('csp-missing-base-uri'));
  });

  it('allows http://localhost when allowDevLocalhost is true', () => {
    const policy =
      "default-src 'none'; script-src 'self'; connect-src 'self' http://localhost:5173; object-src 'none'; base-uri 'self'";
    const strictFindings = analyzeCsp(policy, { allowDevLocalhost: false });
    assert.ok(strictFindings.some((f) => f.ruleId === 'csp-insecure-http'));

    const devFindings = analyzeCsp(policy, { allowDevLocalhost: true });
    assert.equal(devFindings.length, 0);
  });

  it('does not flag unsafe-inline when paired with a SHA-256 hash', () => {
    const policy =
      "default-src 'none'; script-src 'self' 'sha256-abc123=' 'unsafe-inline'; object-src 'none'; base-uri 'self'";
    const findings = analyzeCsp(policy);
    assert.equal(findings.some((f) => f.ruleId === 'csp-unsafe-inline-script'), false);
  });

  it('flags empty CSP policies', () => {
    const findings = analyzeCsp('   ;  ');
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.ruleId, 'csp-empty');
  });

  it('formats CSP snippets for meta and Electron onHeadersReceived', () => {
    const policy = generateBaselineCsp();
    const meta = formatCspSnippet(policy, 'meta');
    assert.ok(meta.startsWith('<meta http-equiv="Content-Security-Policy"'));

    const header = formatCspSnippet(policy, 'header');
    assert.ok(header.includes('session.defaultSession.webRequest.onHeadersReceived'));
    assert.ok(header.includes("'Content-Security-Policy'"));
  });
});
