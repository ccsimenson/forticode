import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runCli } from '../dist/cli/index.js';
import { formatSarifReport, scanTarget } from '../dist/index.js';

async function withTempProject(
  files: Record<string, string>,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'forticode-test-'));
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

function createMemoryIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (text: string) => out.push(text),
      stderr: (text: string) => err.push(text),
    },
  };
}

describe('Scanner & CLI integration', () => {
  it('scans an insecure Electron project and emits valid SARIF 2.1.0 + failing CI exit code', async () => {
    await withTempProject(
      {
        'package.json': JSON.stringify({
          name: 'insecure-demo',
          devDependencies: { electron: '^35.0.0' },
        }),
        'src/main.ts': `
          import { BrowserWindow } from 'electron';
          export function createWindow() {
            return new BrowserWindow({
              webPreferences: {
                nodeIntegration: true,
                contextIsolation: false,
              },
            });
          }
        `,
        'src/index.html': `<!DOCTYPE html>
<html>
  <body>
    <script>alert('xss')</script>
  </body>
</html>`,
      },
      async (dir) => {
        const report = await scanTarget(dir);
        assert.equal(report.summary.isElectronProject, true);
        assert.equal(report.summary.cspSourcesFound, 0);

        const ruleIds = new Set(report.findings.map((f) => f.ruleId));
        assert.ok(ruleIds.has('electron-node-integration'));
        assert.ok(ruleIds.has('electron-context-isolation-disabled'));
        assert.ok(ruleIds.has('electron-missing-csp'));
        assert.ok(ruleIds.has('electron-missing-navigation-guards'));
        assert.ok(ruleIds.has('electron-missing-fuses'));
        assert.ok(ruleIds.has('html-inline-script'));

        const sarif = JSON.parse(formatSarifReport(report)) as {
          version: string;
          runs: Array<{ tool: { driver: { name: string; rules: unknown[] } }; results: unknown[] }>;
        };
        assert.equal(sarif.version, '2.1.0');
        assert.equal(sarif.runs[0]?.tool.driver.name, 'forticode');
        assert.ok((sarif.runs[0]?.results.length ?? 0) >= 6);
        assert.ok((sarif.runs[0]?.tool.driver.rules.length ?? 0) >= 6);

        // CLI returns exit code 1 by default on high/critical findings
        const mem1 = createMemoryIo();
        const code1 = await runCli(['scan', dir, '--format', 'json'], mem1.io);
        assert.equal(code1, 1);
        const parsedJson = JSON.parse(mem1.out.join('\n')) as { summary: { total: number } };
        assert.equal(parsedJson.summary.total, report.summary.total);

        // CLI returns exit code 0 with --fail-on none and writes --output file
        const outFile = path.join(dir, 'reports', 'forticode.sarif');
        const mem2 = createMemoryIo();
        const code2 = await runCli(
          ['scan', dir, '--format', 'sarif', '--fail-on', 'none', '--output', outFile],
          mem2.io,
        );
        assert.equal(code2, 0);
        const written = await fs.readFile(outFile, 'utf8');
        assert.equal(JSON.parse(written).version, '2.1.0');
      },
    );
  });

  it('passes a hardened Electron project with zero findings and exit code 0', async () => {
    await withTempProject(
      {
        'package.json': JSON.stringify({
          name: 'hardened-demo',
          devDependencies: {
            electron: '^35.0.0',
            '@electron/fuses': '^1.8.0',
            '@electron-forge/plugin-fuses': '^7.5.0',
          },
        }),
        'forge.config.ts': `
          import { FusesPlugin } from '@electron-forge/plugin-fuses';
          import { FuseVersion, FuseV1Options } from '@electron/fuses';
          export default {
            plugins: [
              new FusesPlugin({
                version: FuseVersion.V1,
                [FuseV1Options.RunAsNode]: false,
                [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
                [FuseV1Options.EnableNodeCliInspectArguments]: false,
                [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
                [FuseV1Options.OnlyLoadAppFromAsar]: true,
              }),
            ],
          };
        `,
        'src/main.ts': `
          import { BrowserWindow, ipcMain, session, shell } from 'electron';

          export function setupSecurity() {
            session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
              callback({
                responseHeaders: {
                  ...details.responseHeaders,
                  'Content-Security-Policy': [
                    "default-src 'none'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'self'",
                  ],
                },
              });
            });
          }

          export function createWindow() {
            const win = new BrowserWindow({
              webPreferences: {
                contextIsolation: true,
                sandbox: true,
                nodeIntegration: false,
                preload: './preload.js',
              },
            });
            win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
            win.webContents.on('will-navigate', (event) => event.preventDefault());
            return win;
          }

          ipcMain.handle('open:docs', (event, target: string) => {
            if (!event.senderFrame?.url.startsWith('app://')) throw new Error('Denied');
            const parsed = new URL(target);
            if (parsed.protocol !== 'https:') throw new Error('Denied');
            return shell.openExternal(parsed.toString());
          });
        `,
        'src/preload.ts': `
          import { contextBridge, ipcRenderer } from 'electron';
          contextBridge.exposeInMainWorld('desktop', {
            openDocs: (url: string) => ipcRenderer.invoke('open:docs', url),
          });
        `,
        'src/index.html': `<!DOCTYPE html>
<html>
  <body>
    <div id="app"></div>
    <script type="module" src="./renderer.js"></script>
  </body>
</html>`,
      },
      async (dir) => {
        const mem = createMemoryIo();
        const code = await runCli(['scan', dir, '--no-color'], mem.io);
        assert.equal(code, 0, `Expected 0 findings, got:\n${mem.out.join('\n')}`);
        assert.match(mem.out.join('\n'), /No security issues found\./);
      },
    );
  });

  it('supports csp check and csp init CLI subcommands and returns exit code 2 on bad args', async () => {
    const checkBad = createMemoryIo();
    const badCode = await runCli(['csp', 'check', "default-src * 'unsafe-inline'", '--no-color'], checkBad.io);
    assert.equal(badCode, 1);
    assert.match(checkBad.out.join('\n'), /csp-unsafe-inline-script/);

    const initHeader = createMemoryIo();
    const initCode = await runCli(['csp', 'init', '--format', 'header', '--protocol', 'app'], initHeader.io);
    assert.equal(initCode, 0);
    assert.match(initHeader.out.join('\n'), /onHeadersReceived/);
    assert.match(initHeader.out.join('\n'), /app:/);

    const invalid = createMemoryIo();
    const errCode = await runCli(['scan', '.', '--format', 'xml'], invalid.io);
    assert.equal(errCode, 2);
    assert.match(invalid.err.join('\n'), /Invalid --format/);
  });
});
