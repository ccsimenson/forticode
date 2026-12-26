import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { analyzeAst } from '../dist/index.js';

describe('AST & Electron Fuses analyzer', () => {
  it('flags insecure BrowserWindow webPreferences', () => {
    const code = `
      import { BrowserWindow } from 'electron';
      const win = new BrowserWindow({
        webPreferences: {
          nodeIntegration: true,
          contextIsolation: false,
          sandbox: false,
          webSecurity: false,
          allowRunningInsecureContent: true,
          experimentalFeatures: true,
          enableBlinkFeatures: 'ExecCommandInJavaScript',
        },
      });
    `;

    const res = analyzeAst(code, 'src/main.ts');
    assert.equal(res.usesElectron, true);
    assert.equal(res.hasBrowserWindow, true);

    const ids = new Set(res.findings.map((f) => f.ruleId));
    assert.ok(ids.has('electron-node-integration'));
    assert.ok(ids.has('electron-context-isolation-disabled'));
    assert.ok(ids.has('electron-sandbox-disabled'));
    assert.ok(ids.has('electron-web-security-disabled'));
    assert.ok(ids.has('electron-allow-running-insecure-content'));
    assert.ok(ids.has('electron-experimental-features'));
  });

  it('extracts and validates CSP from session.webRequest.onHeadersReceived', () => {
    const code = `
      import { session } from 'electron';
      session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
        callback({
          responseHeaders: {
            ...details.responseHeaders,
            'Content-Security-Policy': ["default-src * 'unsafe-eval'"],
          },
        });
      });
    `;

    const res = analyzeAst(code, 'src/main.ts');
    assert.equal(res.cspCount, 1);
    const ids = new Set(res.findings.map((f) => f.ruleId));
    assert.ok(ids.has('csp-wildcard-source'));
    assert.ok(ids.has('csp-unsafe-eval'));
  });

  it('detects raw ipcRenderer exposure via contextBridge while allowing narrow or allowlisted wrappers', () => {
    const insecurePreload = `
      import { contextBridge, ipcRenderer } from 'electron';
      contextBridge.exposeInMainWorld('api', {
        raw: ipcRenderer,
        send: (channel: string, ...args: unknown[]) => ipcRenderer.send(channel, ...args),
      });
    `;
    const badRes = analyzeAst(insecurePreload, 'src/preload.ts');
    assert.equal(badRes.findings.filter((f) => f.ruleId === 'electron-expose-raw-ipcrenderer').length, 2);

    const securePreload = `
      import { contextBridge, ipcRenderer } from 'electron';
      const ALLOWED = new Set(['settings:get']);
      contextBridge.exposeInMainWorld('api', {
        getSettings: () => ipcRenderer.invoke('settings:get'),
        safeSend: (channel: string, payload: unknown) => {
          if (ALLOWED.has(channel)) ipcRenderer.send(channel, payload);
        },
      });
    `;
    const goodRes = analyzeAst(securePreload, 'src/preload.ts');
    assert.equal(goodRes.findings.length, 0);
  });

  it('checks IPC sender validation and shell.openExternal protocol checks', () => {
    const insecure = `
      import { ipcMain, shell } from 'electron';
      ipcMain.handle('open-link', (_event, url: string) => {
        return shell.openExternal(url);
      });
    `;
    const badRes = analyzeAst(insecure, 'src/ipc.ts');
    const badIds = new Set(badRes.findings.map((f) => f.ruleId));
    assert.ok(badIds.has('electron-ipc-missing-sender-validation'));
    assert.ok(badIds.has('electron-unsafe-open-external'));

    const secure = `
      import { ipcMain, shell } from 'electron';
      ipcMain.handle('open-link', (event, rawUrl: string) => {
        if (!event.senderFrame?.url.startsWith('app://')) throw new Error('Untrusted frame');
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'https:') throw new Error('Blocked protocol');
        return shell.openExternal(parsed.toString());
      });
    `;
    const goodRes = analyzeAst(secure, 'src/ipc.ts');
    assert.equal(goodRes.findings.length, 0);
  });

  it('audits Electron Fuses in FusesPlugin and flipFuses configs', () => {
    const insecureFuses = `
      import { FusesPlugin } from '@electron-forge/plugin-fuses';
      import { FuseVersion, FuseV1Options } from '@electron/fuses';
      export default {
        plugins: [
          new FusesPlugin({
            version: FuseVersion.V1,
            [FuseV1Options.RunAsNode]: true,
            [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: true,
            [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: false,
            [FuseV1Options.OnlyLoadAppFromAsar]: false,
          }),
        ],
      };
    `;
    const badRes = analyzeAst(insecureFuses, 'forge.config.ts');
    assert.equal(badRes.hasFusesConfig, true);
    assert.equal(badRes.findings.filter((f) => f.ruleId === 'electron-insecure-fuse').length, 4);

    const secureFuses = `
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
    `;
    const goodRes = analyzeAst(secureFuses, 'forge.config.ts');
    assert.equal(goodRes.hasFusesConfig, true);
    assert.equal(goodRes.findings.length, 0);
  });
});
