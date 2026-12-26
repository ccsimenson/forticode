import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { analyzeHtml } from '../dist/index.js';

describe('HTML analyzer', () => {
  it('validates CSP <meta> tags and catches inline scripts, event handlers, javascript: URIs, and insecure webviews', () => {
    const html = `<!DOCTYPE html>
<html>
  <head>
    <meta http-equiv="Content-Security-Policy" content="default-src 'self' 'unsafe-inline'" />
  </head>
  <body>
    <button onclick="doThing()">Click</button>
    <a href="javascript:alert(1)">Bad link</a>
    <script>console.log('inline');</script>
    <script type="application/json">{"safe": true}</script>
    <script src="./renderer.js"></script>
    <webview src="https://example.com" nodeintegration allowpopups></webview>
    <webview src="https://example.com" nodeintegration="false"></webview>
  </body>
</html>`;

    const result = analyzeHtml(html, 'index.html');
    assert.equal(result.cspCount, 1);

    const ruleIds = result.findings.map((f) => f.ruleId);
    assert.ok(ruleIds.includes('csp-unsafe-inline-script'));
    assert.ok(ruleIds.includes('html-inline-event-handler'));
    assert.ok(ruleIds.includes('html-javascript-uri'));
    assert.equal(ruleIds.filter((id) => id === 'html-inline-script').length, 1);
    assert.equal(ruleIds.filter((id) => id === 'html-webview-insecure').length, 2);

    const inlineScriptFinding = result.findings.find((f) => f.ruleId === 'html-inline-script');
    assert.equal(inlineScriptFinding?.location.line, 9);
  });

  it('produces zero findings for a clean HTML file with a strict CSP', () => {
    const html = `<!DOCTYPE html>
<html>
  <head>
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'self'"
    />
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="./main.js"></script>
  </body>
</html>`;

    const result = analyzeHtml(html, 'renderer/index.html');
    assert.equal(result.cspCount, 1);
    assert.equal(result.findings.length, 0);
  });
});
