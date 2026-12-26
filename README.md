<div align="center">
  <h1>FortiCode</h1>
  <p>A focused security and Content Security Policy (CSP) auditing CLI for modern Electron applications.</p>

  [![Status: Pre-Alpha](https://img.shields.io/badge/Status-Pre--Alpha-orange.svg)](#project-status)
  [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
  [![GitHub stars](https://img.shields.io/github/stars/ccsimenson/forticode?style=social)](https://github.com/ccsimenson/forticode/stargazers)
  [![GitHub issues](https://img.shields.io/github/issues/ccsimenson/forticode)](https://github.com/ccsimenson/forticode/issues)
  [![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](http://makeapullrequest.com)
</div>

## Project Status

> **Pre-Alpha / Planning** — FortiCode is currently in the design and scoping phase. No runnable CLI or application code has been committed yet.

## Why FortiCode?

Electron apps pair web rendering with OS-level privileges, where a weak CSP or misconfigured `BrowserWindow` can turn XSS into remote code execution. Existing scanners either check generic web CSP strings without Electron context, or focus on heavy desktop SAST workflows that lack modern Electron checks (such as Electron Fuses, `contextBridge` exposure hygiene, and Vite/bundler-aware CSP remediation).

FortiCode aims to be a **fast, CLI-first auditor** that fits directly into local development and CI pipelines—finding Electron-specific CSP and hardening issues and proposing concrete fixes.

## Focused MVP Scope (v0.1)

1. **Electron CSP Analysis & Generation**
   - Detects CSP policies defined in HTML `<meta http-equiv="Content-Security-Policy">` tags and main-process `session.webRequest.onHeadersReceived` handlers.
   - Flags unsafe directives (`unsafe-inline`, `unsafe-eval`, wildcard origins, missing `default-src` / `object-src 'none'` / `base-uri 'self'`) and inline `<script>` / event-handler violations.
   - Generates a strict baseline CSP tailored for Electron (distinguishing local/custom-protocol production builds from dev servers).
2. **Modern Electron Hardening Checks**
   - `BrowserWindow` `webPreferences` (`contextIsolation`, `sandbox`, `nodeIntegration`, `webSecurity`, `allowRunningInsecureContent`).
   - Navigation and window-creation guards (`will-navigate`, `setWindowOpenHandler`, unsafe `shell.openExternal` usage).
   - Preload and IPC hygiene (detecting raw `ipcRenderer` exposure via `contextBridge` and missing IPC sender validation).
   - Electron Fuses configuration checks (`@electron/fuses` / Electron Forge / electron-builder configs).
3. **Developer & CI-Friendly Output**
   - Concise terminal output with file/line references, severity levels, and remediation snippets.
   - JSON and SARIF export for GitHub Code Scanning and CI quality gates.

### Explicitly Out of Scope for v0.1

To keep FortiCode focused and avoid duplicating mature tools, the following are delegated or deferred:
- **npm vulnerability scanning** — use `npm audit`, Dependabot, or OSV-Scanner.
- **Custom GitHub OAuth / repo scanner UI** — integrate via GitHub Actions + SARIF upload.
- **Desktop GUI (Electron + React + MUI)** — deferred until the core scanning engine and CLI are proven.

## Planned Architecture

- **Core Engine (`@forticode/core`)**: TypeScript library performing AST (JS/TS), HTML, and config analysis plus CSP parsing/generation.
- **CLI (`forticode`)**: Zero-config command-line interface (`forticode scan .`, `forticode csp check`, `forticode csp init`) with terminal, JSON, and SARIF formatters.
- **CI Integration**: Reusable GitHub Action outputting SARIF results directly to pull requests.

## Roadmap

- **Phase 1 — Core Engine & CLI (MVP)**: CSP parser/validator (HTML + `onHeadersReceived`), inline script detection, core `BrowserWindow` / Fuses checks, and terminal + JSON/SARIF output.
- **Phase 2 — Auto-Fixes & CI**: Safe autofix patches for common misconfigurations, config file (`.forticoderc`), and GitHub Action.
- **Phase 3 — Interactive UI (Optional)**: Lightweight local web or desktop UI backed by the same core engine for visual CSP editing and policy simulation.

## Contributing

Contributions and feedback on the v0.1 scope are welcome! Feel free to open an issue or submit a pull request:

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/your-feature`)
3. Commit your changes (`git commit -m "Add your feature"`)
4. Push to the branch (`git push origin feature/your-feature`)
5. Open a Pull Request

## License

This project is licensed under the MIT License — see [LICENSE](LICENSE) for details.

## Contact

- GitHub: [@ccsimenson](https://github.com/ccsimenson)
- Repository: [https://github.com/ccsimenson/forticode](https://github.com/ccsimenson/forticode)
