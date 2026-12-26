import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runCli } from '../dist/cli/index.js';
import { analyzeCsp, fixCsp, fixFileContent, scanTarget } from '../dist/index.js';

async function withTempProject(
  files: Record<string, string>,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'forticode-fix-'));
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

describe('CSP & source autofixer', () => {
  it('hardens weak CSP strings so they pass analyzeCsp cleanly', () => {
    const weak = "script-src 'self' 'unsafe-inline' 'unsafe-eval' *; script-src 'self'; referrer no-referrer";
    const result = fixCsp(weak);
    assert.equal(result.changed, true);
    assert.ok(result.actions.length >= 4);

    const remaining = analyzeCsp(result.fixed);
    assert.equal(remaining.length, 0, `Expected 0 remaining findings, got: ${JSON.stringify(remaining)}`);
  });

  it('replaces empty CSP with a strict baseline', () => {
    const res = fixCsp('   ');
    assert.equal(res.changed, true);
    assert.equal(analyzeCsp(res.fixed).length, 0);
  });

  it('fixes webPreferences, Fuses, and onHeadersReceived CSP in JS/TS while respecting inline ignores', () => {
    const src = `
import { BrowserWindow, session } from 'electron';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { FuseVersion, FuseV1Options } from '@electron/fuses';

const win = new BrowserWindow({
  webPreferences: {
    nodeIntegration: true,
    contextIsolation: false,
    // forticode-disable-next-line electron-sandbox-disabled
    sandbox: false,
    webSecurity: false,
  },
});

session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
  callback({
    responseHeaders: {
      ...details.responseHeaders,
      'Content-Security-Policy': ["default-src * 'unsafe-inline' 'unsafe-eval'"],
    },
  });
});

export const fuses = new FusesPlugin({
  version: FuseVersion.V1,
  [FuseV1Options.RunAsNode]: true,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: false,
});
`;

    const res = fixFileContent(src, 'src/main.ts');
    assert.equal(res.changed, true);
    assert.match(res.content, /nodeIntegration: false/);
    assert.match(res.content, /contextIsolation: true/);
    // Suppressed line must remain untouched
    assert.match(res.content, /sandbox: false/);
    assert.match(res.content, /webSecurity: true/);
    assert.match(res.content, /\[FuseV1Options\.RunAsNode\]: false/);
    assert.match(res.content, /\[FuseV1Options\.EnableEmbeddedAsarIntegrityValidation\]: true/);
    assert.doesNotMatch(res.content, /'unsafe-eval'/);
    assert.doesNotMatch(res.content, /'unsafe-inline'/);
  });

  it('fixes HTML meta CSP and removes insecure <webview> attributes', () => {
    const html = `<!DOCTYPE html>
<html>
  <head>
    <meta http-equiv="Content-Security-Policy" content="default-src 'self' 'unsafe-inline'" />
  </head>
  <body>
    <webview src="https://example.com" nodeintegration allowpopups></webview>
    <webview src="https://example.com" nodeintegration="false"></webview>
  </body>
</html>`;

    const res = fixFileContent(html, 'index.html');
    assert.equal(res.changed, true);
    assert.doesNotMatch(res.content, /'unsafe-inline'/);
    assert.doesNotMatch(res.content, /allowpopups/);
    assert.match(res.content, /<webview src="https:\/\/example\.com"><\/webview>/);
    assert.match(res.content, /nodeintegration="false"/);
  });

  it('supports CLI --fix --dry-run, --fix in-place, and `csp fix`', async () => {
    await withTempProject(
      {
        'package.json': JSON.stringify({
          name: 'fixable-app',
          devDependencies: {
            electron: '^35.0.0',
            '@electron/fuses': '^1.8.0',
          },
        }),
        'forge.config.ts': `
          import { FusesPlugin } from '@electron-forge/plugin-fuses';
          import { FuseVersion, FuseV1Options } from '@electron/fuses';
          export default {
            plugins: [
              new FusesPlugin({
                version: FuseVersion.V1,
                [FuseV1Options.RunAsNode]: true,
                [FuseV1Options.OnlyLoadAppFromAsar]: false,
              }),
            ],
          };
        `,
        'src/main.ts': `
          import { BrowserWindow } from 'electron';
          export function createWindow() {
            const win = new BrowserWindow({
              webPreferences: {
                nodeIntegration: true,
                contextIsolation: false,
                sandbox: false,
              },
            });
            win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
            return win;
          }
        `,
        'src/index.html': `<!DOCTYPE html>
<html>
  <head>
    <meta http-equiv="Content-Security-Policy" content="default-src 'self' 'unsafe-inline' 'unsafe-eval'" />
  </head>
  <body></body>
</html>`,
      },
      async (dir) => {
        // 1. Dry run reports fixes without modifying files
        const dryOut: string[] = [];
        const dryErr: string[] = [];
        const dryCode = await runCli(['scan', dir, '--fix', '--dry-run', '--no-color'], {
          stdout: (s) => dryOut.push(s),
          stderr: (s) => dryErr.push(s),
        });
        assert.equal(dryCode, 1);
        assert.match(dryErr.join('\n'), /Dry-run:/);
        const mainAfterDry = await fs.readFile(path.join(dir, 'src/main.ts'), 'utf8');
        assert.match(mainAfterDry, /nodeIntegration: true/);

        // 2. Real --fix updates files and passes subsequent scan with 0 findings
        const fixOut: string[] = [];
        const fixErr: string[] = [];
        const fixCode = await runCli(['scan', dir, '--fix', '--no-color'], {
          stdout: (s) => fixOut.push(s),
          stderr: (s) => fixErr.push(s),
        });
        assert.equal(fixCode, 0, `Expected 0 after --fix, got:\n${fixOut.join('\n')}`);
        assert.match(fixErr.join('\n'), /Fixed:/);
        assert.match(fixOut.join('\n'), /No security issues found\./);

        const rescan = await scanTarget(dir);
        assert.equal(rescan.findings.length, 0);
      },
    );

    // 3. Standalone `forticode csp fix`
    const cspOut: string[] = [];
    const cspErr: string[] = [];
    const cspCode = await runCli(
      ['csp', 'fix', "script-src 'self' 'unsafe-eval' *", '--format', 'meta'],
      {
        stdout: (s) => cspOut.push(s),
        stderr: (s) => cspErr.push(s),
      },
    );
    assert.equal(cspCode, 0);
    assert.match(cspOut.join('\n'), /^<meta http-equiv="Content-Security-Policy"/);
    assert.doesNotMatch(cspOut.join('\n'), /unsafe-eval/);
  });
});
