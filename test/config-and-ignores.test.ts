import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runCli } from '../dist/cli/index.js';
import { loadConfig, parseInlineIgnores, scanTarget } from '../dist/index.js';

async function withTempProject(
  files: Record<string, string>,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'forticode-cfg-'));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = path.join(dir, relPath);
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.writeFile(fullPath, content, 'utf8');
    }
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe('Config (.forticoderc) & inline ignores', () => {
  it('parses JS/TS and HTML inline disable directives with optional reasons', () => {
    const js = [
      '// forticode-disable-next-line electron-sandbox-disabled -- legacy native addon',
      'sandbox: false,',
      'webSecurity: false, // forticode-disable-line electron-web-security-disabled',
    ].join('\n');
    const ignores = parseInlineIgnores(js);
    assert.equal(ignores.disableAllFile, false);
    assert.ok(ignores.lineRules.get(2)?.has('electron-sandbox-disabled'));
    assert.ok(ignores.lineRules.get(3)?.has('electron-web-security-disabled'));

    const html = '<!-- forticode-disable-file html-inline-script -->\n<script>alert(1)</script>';
    const htmlIgnores = parseInlineIgnores(html);
    assert.ok(htmlIgnores.fileRules.has('html-inline-script'));
  });

  it('applies .forticoderc.json ignore paths, allowDevLocalhost, rule overrides, and failOn', async () => {
    await withTempProject(
      {
        'package.json': JSON.stringify({
          name: 'configured-app',
          devDependencies: { electron: '^35.0.0' },
        }),
        '.forticoderc.json': JSON.stringify({
          ignore: ['legacy'],
          allowDevLocalhost: true,
          failOn: 'critical',
          rules: {
            'electron-missing-fuses': 'off',
            'electron-missing-navigation-guards': 'info',
          },
        }),
        'legacy/old.ts': `
          import { BrowserWindow } from 'electron';
          new BrowserWindow({ webPreferences: { nodeIntegration: true } });
        `,
        'src/main.ts': `
          import { BrowserWindow } from 'electron';
          export function createWindow() {
            return new BrowserWindow({
              webPreferences: {
                contextIsolation: true,
                // forticode-disable-next-line electron-sandbox-disabled -- needed for local test
                sandbox: false,
              },
            });
          }
        `,
        'src/index.html': `<!DOCTYPE html>
<html>
  <head>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; connect-src 'self' http://localhost:5173; object-src 'none'; base-uri 'self'" />
  </head>
  <body>
    <!-- forticode-disable-next-line html-inline-script -->
    <script>console.log('ignored');</script>
  </body>
</html>`,
      },
      async (dir) => {
        const report = await scanTarget(dir);
        const ruleIds = report.findings.map((f) => f.ruleId);

        // legacy/ ignored, inline ignores respected, fuses turned off, localhost allowed
        assert.equal(ruleIds.includes('electron-node-integration'), false);
        assert.equal(ruleIds.includes('electron-sandbox-disabled'), false);
        assert.equal(ruleIds.includes('html-inline-script'), false);
        assert.equal(ruleIds.includes('csp-insecure-http'), false);
        assert.equal(ruleIds.includes('electron-missing-fuses'), false);

        // Downgraded severity override applied
        const navFinding = report.findings.find((f) => f.ruleId === 'electron-missing-navigation-guards');
        assert.ok(navFinding);
        assert.equal(navFinding.severity, 'info');

        // CLI respects failOn: 'critical' from config -> exit 0
        const out: string[] = [];
        const err: string[] = [];
        const exitCode = await runCli(['scan', dir, '--no-color'], {
          stdout: (s) => out.push(s),
          stderr: (s) => err.push(s),
        });
        assert.equal(exitCode, 0);

        // --no-config bypasses .forticoderc.json and finds legacy/old.ts critical issue
        const rawReport = await scanTarget(dir, { noConfig: true });
        assert.ok(rawReport.findings.some((f) => f.ruleId === 'electron-node-integration'));
      },
    );
  });

  it('loads config from package.json "forticode" field and rejects invalid rule values', async () => {
    await withTempProject(
      {
        'package.json': JSON.stringify({
          name: 'pkg-cfg',
          forticode: {
            allowDevLocalhost: true,
            rules: { 'csp-missing-base-uri': 'off' },
          },
        }),
      },
      async (dir) => {
        const loaded = await loadConfig(dir);
        assert.equal(loaded.config.allowDevLocalhost, true);
        assert.equal(loaded.config.rules?.['csp-missing-base-uri'], 'off');
      },
    );

    await withTempProject(
      {
        '.forticoderc.json': JSON.stringify({
          rules: { 'csp-empty': 'invalid-level' },
        }),
      },
      async (dir) => {
        await assert.rejects(() => loadConfig(dir), /Invalid rule setting/);
      },
    );
  });
});
