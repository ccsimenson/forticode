<div align="center">
  <h1>FortiCode</h1>
  <p>A focused security and Content Security Policy (CSP) auditing CLI & library for modern Electron applications.</p>

  [![Version: 0.1.0](https://img.shields.io/badge/Version-0.1.0--alpha-blue.svg)](#installation)
  [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
  [![GitHub stars](https://img.shields.io/github/stars/ccsimenson/forticode?style=social)](https://github.com/ccsimenson/forticode/stargazers)
  [![GitHub issues](https://img.shields.io/github/issues/ccsimenson/forticode)](https://github.com/ccsimenson/forticode/issues)
  [![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](http://makeapullrequest.com)
</div>

## Why FortiCode?

Electron apps pair web rendering with OS-level privileges, where a weak CSP or misconfigured `BrowserWindow` can turn XSS into remote code execution. FortiCode is a fast, zero-bloat TypeScript CLI and library built for local development and CI pipelines—focusing on Electron-specific CSP validation, modern hardening checks (`webPreferences`, IPC/preload hygiene, `shell.openExternal`, Electron Fuses), and SARIF 2.1.0 output for GitHub Code Scanning.

## Features (v0.1)

- **Electron CSP Analysis & Generation**
  - Extracts and validates CSPs from HTML `<meta http-equiv="Content-Security-Policy">` tags and main-process `session.webRequest.onHeadersReceived` handlers.
  - Flags `'unsafe-inline'`, `'unsafe-eval'`, wildcard/broad schemes, plaintext `http://` origins, duplicate/deprecated directives, and missing `default-src` / `object-src 'none'` / `base-uri`.
  - Generates strict baseline Electron CSPs as raw strings, `<meta>` tags, or `onHeadersReceived` snippets.
- **HTML & Renderer Hygiene**
  - Detects inline executable `<script>` blocks, inline `on*` event handlers, `javascript:` URIs, and insecure `<webview>` attributes (`nodeintegration`, `allowpopups`, `disablewebsecurity`).
- **Modern Electron Hardening & Fuses**
  - Audits `BrowserWindow` / `BrowserView` / `WebContentsView` `webPreferences` (`nodeIntegration`, `contextIsolation`, `sandbox`, `webSecurity`, `allowRunningInsecureContent`, `experimentalFeatures`, `enableBlinkFeatures`).
  - Audits preload `contextBridge.exposeInMainWorld` raw `ipcRenderer` leaks, `ipcMain` sender validation, unvalidated `shell.openExternal` calls, and missing navigation guards (`will-navigate` / `setWindowOpenHandler`).
  - Audits Electron Fuses (`FusesPlugin` / `flipFuses`) for `RunAsNode`, `EnableNodeOptionsEnvironmentVariable`, `EnableNodeCliInspectArguments`, `EnableEmbeddedAsarIntegrityValidation`, and `OnlyLoadAppFromAsar`.
- **CI-Ready Reporting**
  - Outputs human-readable terminal diagnostics, JSON, and **SARIF 2.1.0** for GitHub Code Scanning, with configurable `--fail-on` severity exit codes.

## Installation

### Prerequisites

- Node.js 22.x or later

### Local Development

```bash
git clone https://github.com/ccsimenson/forticode.git
cd forticode
npm install
npm run build
npm test
```

## CLI Usage

```bash
# Scan an Electron project directory (default: current directory)
node dist/cli/index.js scan ./path/to/electron-app

# Output SARIF 2.1.0 for GitHub Code Scanning
node dist/cli/index.js scan ./path/to/electron-app --format sarif --output forticode.sarif

# Control CI failure threshold (critical | high | medium | low | info | none)
node dist/cli/index.js scan ./path/to/electron-app --fail-on medium

# Validate a raw CSP string directly
node dist/cli/index.js csp check "default-src 'self' 'unsafe-inline'"

# Generate a strict Electron CSP snippet (raw | meta | header)
node dist/cli/index.js csp init --preset strict --format header --protocol app
```

## Programmatic API

```ts
import { analyzeCsp, formatSarifReport, generateBaselineCsp, scanTarget } from 'forticode';

const report = await scanTarget('./my-electron-app');
console.log(report.summary);

const sarifJson = formatSarifReport(report);
const baseline = generateBaselineCsp({ preset: 'vite', customProtocol: 'app' });
const cspFindings = analyzeCsp(baseline);
```

## Architecture

- `src/core/csp/` — W3C CSP parser, Electron-focused CSP analyzer, and baseline snippet generator.
- `src/core/analyzers/html.ts` — `parse5`-based HTML analyzer (`<meta>` CSP, inline scripts, event handlers, `javascript:` URIs, `<webview>`).
- `src/core/analyzers/ast.ts` — `@typescript-eslint/typescript-estree` JS/TS/JSX/TSX analyzer (`webPreferences`, `onHeadersReceived`, IPC/preload, `shell.openExternal`, navigation guards, and Electron Fuses).
- `src/core/scanner.ts` — Project walker and project-level Electron checks.
- `src/core/formatters/` — Terminal text, JSON, and SARIF 2.1.0 formatters.
- `src/cli/index.ts` — Zero-dependency `node:util` CLI entrypoint.

### Explicitly Delegated / Out of Scope

- **npm vulnerability scanning** — use `npm audit`, Dependabot, or OSV-Scanner.
- **Custom GitHub OAuth / repo-scanning SaaS UI** — integrate via GitHub Actions uploading SARIF to GitHub Code Scanning.

## Roadmap

- **v0.1 (Current)**: Core scanning engine, CLI (`scan`, `csp check`, `csp init`), text/JSON/SARIF formatters, and test suite.
- **v0.2**: Safe `--fix` autofixes, `.forticoderc` configuration & inline rule ignores, and a reusable GitHub Action.
- **v0.3 (Optional)**: Lightweight local interactive UI backed by the core engine for visual CSP editing.

## Contributing

Contributions are welcome!

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/your-feature`)
3. Run `npm run typecheck && npm test`
4. Commit your changes and open a Pull Request

## License

This project is licensed under the MIT License — see [LICENSE](LICENSE) for details.

## Contact

- GitHub: [@ccsimenson](https://github.com/ccsimenson)
- Repository: [https://github.com/ccsimenson/forticode](https://github.com/ccsimenson/forticode)
