import { parse, type TSESTree } from '@typescript-eslint/typescript-estree';
import { analyzeCsp } from '../csp/analyzer.js';
import { getRule } from '../rules.js';
import type { Finding } from '../types.js';

export interface AstAnalysisResult {
  findings: Finding[];
  cspCount: number;
  usesElectron: boolean;
  hasBrowserWindow: boolean;
  hasNavigationGuard: boolean;
  hasFusesConfig: boolean;
  parseError?: string;
}

export interface AnalyzeAstOptions {
  allowDevLocalhost?: boolean;
}

const SKIP_KEYS = new Set(['parent', 'loc', 'range', 'tokens', 'comments']);

const INSECURE_FUSE_EXPECTATIONS: Record<string, { expected: boolean; reason: string }> = {
  RunAsNode: {
    expected: false,
    reason: 'allows running the packaged Electron binary as a raw Node.js executable via ELECTRON_RUN_AS_NODE',
  },
  EnableNodeOptionsEnvironmentVariable: {
    expected: false,
    reason: 'allows arbitrary code injection via the NODE_OPTIONS environment variable',
  },
  EnableNodeCliInspectArguments: {
    expected: false,
    reason: 'allows attaching a V8 debugger via --inspect / --inspect-brk CLI arguments',
  },
  EnableEmbeddedAsarIntegrityValidation: {
    expected: true,
    reason: 'disables integrity validation of the packaged app.asar archive',
  },
  OnlyLoadAppFromAsar: {
    expected: true,
    reason: 'permits loading unpackaged app code outside app.asar',
  },
};

function makeFinding(
  ruleId: string,
  message: string,
  file: string,
  node?: TSESTree.Node,
  snippet?: string,
): Finding {
  const rule = getRule(ruleId);
  return {
    ruleId: rule.id,
    severity: rule.severity,
    category: rule.category,
    message,
    remediation: rule.remediation,
    location: {
      file,
      line: node?.loc?.start.line,
      column: node?.loc?.start.column !== undefined ? node.loc.start.column + 1 : undefined,
    },
    snippet,
  };
}

function isAstNode(value: unknown): value is TSESTree.Node {
  return typeof value === 'object' && value !== null && 'type' in value && typeof (value as { type: unknown }).type === 'string';
}

function walk(
  node: TSESTree.Node,
  visitor: (current: TSESTree.Node, ancestors: TSESTree.Node[]) => void,
  ancestors: TSESTree.Node[] = [],
): void {
  visitor(node, ancestors);
  ancestors.push(node);
  const record = node as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (SKIP_KEYS.has(key)) continue;
    const child = record[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isAstNode(item)) {
          walk(item, visitor, ancestors);
        }
      }
    } else if (isAstNode(child)) {
      walk(child, visitor, ancestors);
    }
  }
  ancestors.pop();
}

function getPropertyName(key: TSESTree.PropertyName | TSESTree.PrivateIdentifier, computed: boolean): string | null {
  if (!computed) {
    if (key.type === 'Identifier') return key.name;
    if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
    return null;
  }
  // Computed property like [FuseV1Options.RunAsNode] or ['Content-Security-Policy']
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  if (key.type === 'MemberExpression' && !key.computed && key.property.type === 'Identifier') {
    return key.property.name;
  }
  return null;
}

function getStaticString(node: TSESTree.Node | null | undefined): string | null {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') {
    return node.value;
  }
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis.map((q) => q.value.cooked ?? q.value.raw).join('');
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = getStaticString(node.left);
    const right = getStaticString(node.right);
    if (left !== null && right !== null) return left + right;
  }
  return null;
}

function getBooleanLiteral(node: TSESTree.Node | null | undefined): boolean | null {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'boolean') {
    return node.value;
  }
  return null;
}

function isMemberNamed(node: TSESTree.Node, objectName: string, propName: string): boolean {
  if (node.type !== 'MemberExpression' || node.computed) return false;
  if (node.property.type !== 'Identifier' || node.property.name !== propName) return false;
  if (node.object.type === 'Identifier' && node.object.name === objectName) return true;
  // Also allow chained e.g. electron.shell.openExternal
  if (
    node.object.type === 'MemberExpression' &&
    !node.object.computed &&
    node.object.property.type === 'Identifier' &&
    node.object.property.name === objectName
  ) {
    return true;
  }
  return false;
}

function getCalleeMethodName(callee: TSESTree.Expression | TSESTree.Super): string | null {
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier') {
    return callee.property.name;
  }
  return null;
}

function subtreeContains(node: TSESTree.Node, predicate: (n: TSESTree.Node) => boolean): boolean {
  let found = false;
  walk(node, (current) => {
    if (!found && predicate(current)) {
      found = true;
    }
  });
  return found;
}

function inspectWebPreferences(
  obj: TSESTree.ObjectExpression,
  filePath: string,
  findings: Finding[],
): void {
  for (const prop of obj.properties) {
    if (prop.type !== 'Property') continue;
    const name = getPropertyName(prop.key, prop.computed);
    if (!name) continue;
    const boolVal = getBooleanLiteral(prop.value);

    if (
      (name === 'nodeIntegration' ||
        name === 'nodeIntegrationInWorker' ||
        name === 'nodeIntegrationInSubFrames') &&
      boolVal === true
    ) {
      findings.push(
        makeFinding(
          'electron-node-integration',
          `\`webPreferences.${name}\` is set to \`true\`, giving renderer code Node.js access.`,
          filePath,
          prop,
          `${name}: true`,
        ),
      );
    } else if (name === 'contextIsolation' && boolVal === false) {
      findings.push(
        makeFinding(
          'electron-context-isolation-disabled',
          '`webPreferences.contextIsolation` is explicitly disabled (`false`).',
          filePath,
          prop,
          'contextIsolation: false',
        ),
      );
    } else if (name === 'sandbox' && boolVal === false) {
      findings.push(
        makeFinding(
          'electron-sandbox-disabled',
          '`webPreferences.sandbox` is explicitly disabled (`false`).',
          filePath,
          prop,
          'sandbox: false',
        ),
      );
    } else if (name === 'webSecurity' && boolVal === false) {
      findings.push(
        makeFinding(
          'electron-web-security-disabled',
          '`webPreferences.webSecurity` is disabled (`false`), turning off same-origin protections.',
          filePath,
          prop,
          'webSecurity: false',
        ),
      );
    } else if (name === 'allowRunningInsecureContent' && boolVal === true) {
      findings.push(
        makeFinding(
          'electron-allow-running-insecure-content',
          '`webPreferences.allowRunningInsecureContent` is enabled (`true`).',
          filePath,
          prop,
          'allowRunningInsecureContent: true',
        ),
      );
    } else if (name === 'experimentalFeatures' && boolVal === true) {
      findings.push(
        makeFinding(
          'electron-experimental-features',
          '`webPreferences.experimentalFeatures` is enabled (`true`).',
          filePath,
          prop,
          'experimentalFeatures: true',
        ),
      );
    } else if (name === 'enableBlinkFeatures') {
      const strVal = getStaticString(prop.value);
      if (strVal === null || strVal.trim().length > 0) {
        findings.push(
          makeFinding(
            'electron-experimental-features',
            '`webPreferences.enableBlinkFeatures` enables non-standard Blink features.',
            filePath,
            prop,
            strVal ? `enableBlinkFeatures: '${strVal}'` : 'enableBlinkFeatures',
          ),
        );
      }
    }
  }
}

function inspectFusesObject(
  obj: TSESTree.ObjectExpression,
  filePath: string,
  findings: Finding[],
): void {
  for (const prop of obj.properties) {
    if (prop.type !== 'Property') continue;
    const name = getPropertyName(prop.key, prop.computed);
    if (!name) continue;
    const expectation = INSECURE_FUSE_EXPECTATIONS[name];
    if (!expectation) continue;

    const boolVal = getBooleanLiteral(prop.value);
    if (boolVal !== null && boolVal !== expectation.expected) {
      findings.push(
        makeFinding(
          'electron-insecure-fuse',
          `Electron Fuse \`${name}\` is set to \`${String(boolVal)}\` (recommended: \`${String(expectation.expected)}\`), which ${expectation.reason}.`,
          filePath,
          prop,
          `${name}: ${String(boolVal)}`,
        ),
      );
    }
  }
}

function isUnfilteredIpcWrapper(node: TSESTree.Node): boolean {
  // Detects patterns like:
  //   send: (channel, ...args) => ipcRenderer.send(channel, ...args)
  //   invoke: (...args) => ipcRenderer.invoke(...args)
  if (node.type !== 'ArrowFunctionExpression' && node.type !== 'FunctionExpression') {
    return false;
  }
  const paramNames = new Set<string>();
  for (const param of node.params) {
    if (param.type === 'Identifier') paramNames.add(param.name);
    if (param.type === 'RestElement' && param.argument.type === 'Identifier') {
      paramNames.add(param.argument.name);
    }
  }
  if (paramNames.size === 0) return false;

  // If the function checks an allowlist (includes/has/Set/Array check), don't flag it.
  const hasChannelGuard = subtreeContains(node.body, (n) => {
    if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && n.callee.property.type === 'Identifier') {
      return n.callee.property.name === 'includes' || n.callee.property.name === 'has';
    }
    if (n.type === 'SwitchStatement' || n.type === 'IfStatement') {
      return true;
    }
    return false;
  });
  if (hasChannelGuard) return false;

  return subtreeContains(node.body, (n) => {
    if (n.type !== 'CallExpression') return false;
    if (
      !isMemberNamed(n.callee, 'ipcRenderer', 'send') &&
      !isMemberNamed(n.callee, 'ipcRenderer', 'invoke') &&
      !isMemberNamed(n.callee, 'ipcRenderer', 'sendSync') &&
      !isMemberNamed(n.callee, 'ipcRenderer', 'on')
    ) {
      return false;
    }
    const firstArg = n.arguments[0];
    if (!firstArg) return false;
    if (firstArg.type === 'Identifier' && paramNames.has(firstArg.name)) return true;
    if (
      firstArg.type === 'SpreadElement' &&
      firstArg.argument.type === 'Identifier' &&
      paramNames.has(firstArg.argument.name)
    ) {
      return true;
    }
    return false;
  });
}

function inspectContextBridgeExposure(
  call: TSESTree.CallExpression,
  filePath: string,
  findings: Finding[],
): void {
  const exposedArg = call.arguments[1];
  if (!exposedArg) return;

  if (exposedArg.type === 'Identifier' && exposedArg.name === 'ipcRenderer') {
    findings.push(
      makeFinding(
        'electron-expose-raw-ipcrenderer',
        '`contextBridge.exposeInMainWorld` directly exposes `ipcRenderer` to the renderer.',
        filePath,
        exposedArg,
        'contextBridge.exposeInMainWorld(..., ipcRenderer)',
      ),
    );
    return;
  }

  if (exposedArg.type === 'ObjectExpression') {
    for (const prop of exposedArg.properties) {
      if (prop.type === 'SpreadElement' && prop.argument.type === 'Identifier' && prop.argument.name === 'ipcRenderer') {
        findings.push(
          makeFinding(
            'electron-expose-raw-ipcrenderer',
            '`contextBridge.exposeInMainWorld` spreads raw `ipcRenderer` into the exposed API object.',
            filePath,
            prop,
            '...ipcRenderer',
          ),
        );
      } else if (prop.type === 'Property') {
        if (prop.value.type === 'Identifier' && prop.value.name === 'ipcRenderer') {
          findings.push(
            makeFinding(
              'electron-expose-raw-ipcrenderer',
              '`contextBridge.exposeInMainWorld` exposes raw `ipcRenderer` on the bridge object.',
              filePath,
              prop,
              'ipcRenderer',
            ),
          );
        } else if (
          prop.value.type === 'MemberExpression' &&
          prop.value.object.type === 'Identifier' &&
          prop.value.object.name === 'ipcRenderer'
        ) {
          const method = prop.value.property.type === 'Identifier' ? prop.value.property.name : 'method';
          findings.push(
            makeFinding(
              'electron-expose-raw-ipcrenderer',
              `\`contextBridge.exposeInMainWorld\` exposes raw \`ipcRenderer.${method}\` directly without channel filtering.`,
              filePath,
              prop,
              `ipcRenderer.${method}`,
            ),
          );
        } else if (isUnfilteredIpcWrapper(prop.value)) {
          const keyName = getPropertyName(prop.key, prop.computed) ?? 'method';
          findings.push(
            makeFinding(
              'electron-expose-raw-ipcrenderer',
              `Exposed bridge method "${keyName}" forwards arbitrary channel arguments directly to \`ipcRenderer\` without an allowlist.`,
              filePath,
              prop,
              `${keyName}: (channel, ...) => ipcRenderer.*(channel, ...)`,
            ),
          );
        }
      }
    }
  }
}

function inspectIpcMainHandler(
  call: TSESTree.CallExpression,
  filePath: string,
  findings: Finding[],
): void {
  const channel = getStaticString(call.arguments[0]) ?? '<dynamic>';
  const handler = call.arguments[1];
  if (!handler || (handler.type !== 'ArrowFunctionExpression' && handler.type !== 'FunctionExpression')) {
    return;
  }

  const firstParam = handler.params[0];
  if (!firstParam) {
    findings.push(
      makeFinding(
        'electron-ipc-missing-sender-validation',
        `IPC handler for channel "${channel}" does not accept or validate the \`event\` sender.`,
        filePath,
        call,
        `ipcMain (${channel})`,
      ),
    );
    return;
  }

  if (firstParam.type === 'Identifier') {
    const eventName = firstParam.name;
    const checksSender = subtreeContains(handler.body, (n) => {
      if (
        n.type === 'MemberExpression' &&
        !n.computed &&
        n.object.type === 'Identifier' &&
        n.object.name === eventName &&
        n.property.type === 'Identifier' &&
        (n.property.name === 'senderFrame' || n.property.name === 'sender')
      ) {
        return true;
      }
      // Also accept passing `event` to a helper validator function like `validateSender(event)`
      if (
        n.type === 'CallExpression' &&
        n.arguments.some((arg) => arg.type === 'Identifier' && arg.name === eventName)
      ) {
        return true;
      }
      return false;
    });

    if (!checksSender) {
      findings.push(
        makeFinding(
          'electron-ipc-missing-sender-validation',
          `IPC handler for channel "${channel}" does not inspect \`${eventName}.senderFrame\` or \`${eventName}.sender\`.`,
          filePath,
          call,
          `ipcMain (${channel})`,
        ),
      );
    }
  }
}

function findEnclosingFunction(ancestors: TSESTree.Node[]): TSESTree.Node | null {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const candidate = ancestors[i];
    if (
      candidate &&
      (candidate.type === 'FunctionDeclaration' ||
        candidate.type === 'FunctionExpression' ||
        candidate.type === 'ArrowFunctionExpression')
    ) {
      return candidate;
    }
  }
  return null;
}

function hasUrlProtocolValidation(scope: TSESTree.Node): boolean {
  return subtreeContains(scope, (n) => {
    // `parsed.protocol === 'https:'` or `new URL(...)` + protocol check
    if (
      n.type === 'MemberExpression' &&
      !n.computed &&
      n.property.type === 'Identifier' &&
      n.property.name === 'protocol'
    ) {
      return true;
    }
    // `url.startsWith('https://')`
    if (
      n.type === 'CallExpression' &&
      n.callee.type === 'MemberExpression' &&
      !n.callee.computed &&
      n.callee.property.type === 'Identifier' &&
      n.callee.property.name === 'startsWith'
    ) {
      const arg = getStaticString(n.arguments[0]);
      if (arg && /^https?:\/\/|^mailto:/i.test(arg)) return true;
    }
    return false;
  });
}

function extractCspFromHeadersReceived(
  call: TSESTree.CallExpression,
  filePath: string,
  options: AnalyzeAstOptions,
  findings: Finding[],
): number {
  let foundCount = 0;

  walk(call, (node) => {
    if (node.type !== 'Property') return;
    const keyName = getPropertyName(node.key, node.computed);
    if (!keyName || keyName.toLowerCase() !== 'content-security-policy') return;

    const policies: Array<{ value: string; node: TSESTree.Node }> = [];
    if (node.value.type === 'ArrayExpression') {
      for (const el of node.value.elements) {
        if (!el || el.type === 'SpreadElement') continue;
        const str = getStaticString(el);
        if (str !== null) policies.push({ value: str, node: el });
      }
    } else {
      const str = getStaticString(node.value);
      if (str !== null) policies.push({ value: str, node: node.value });
    }

    if (policies.length === 0) {
      // Dynamic CSP variable/expression: count as CSP present so we don't falsely report electron-missing-csp
      foundCount += 1;
      return;
    }

    for (const item of policies) {
      foundCount += 1;
      const cspFindings = analyzeCsp(item.value, {
        location: {
          file: filePath,
          line: item.node.loc?.start.line,
          column: item.node.loc?.start.column !== undefined ? item.node.loc.start.column + 1 : undefined,
        },
        allowDevLocalhost: options.allowDevLocalhost,
      });
      findings.push(...cspFindings);
    }
  });

  return foundCount;
}

/**
 * Analyze a JavaScript or TypeScript source file for Electron security issues,
 * main-process CSP headers, IPC hygiene, and Electron Fuses configuration.
 */
export function analyzeAst(
  content: string,
  filePath: string,
  options: AnalyzeAstOptions = {},
): AstAnalysisResult {
  const findings: Finding[] = [];
  let cspCount = 0;
  let usesElectron = false;
  let hasBrowserWindow = false;
  let hasNavigationGuard = false;
  let hasFusesConfig = false;

  const isJsx = /\.(jsx|tsx)$/i.test(filePath);
  let ast: TSESTree.Program;

  try {
    ast = parse(content, {
      loc: true,
      range: true,
      jsx: isJsx,
    });
  } catch (err) {
    return {
      findings,
      cspCount,
      usesElectron,
      hasBrowserWindow,
      hasNavigationGuard,
      hasFusesConfig,
      parseError: err instanceof Error ? err.message : String(err),
    };
  }

  walk(ast, (node, ancestors) => {
    // Track Electron imports / requires
    if (node.type === 'ImportDeclaration') {
      const src = node.source.value;
      if (src === 'electron') usesElectron = true;
      if (src === '@electron/fuses' || src === '@electron-forge/plugin-fuses') {
        hasFusesConfig = true;
      }
    }

    if (node.type === 'CallExpression') {
      const methodName = getCalleeMethodName(node.callee);

      // require('electron') / require('@electron/fuses')
      if (node.callee.type === 'Identifier' && node.callee.name === 'require') {
        const reqTarget = getStaticString(node.arguments[0]);
        if (reqTarget === 'electron') usesElectron = true;
        if (reqTarget === '@electron/fuses' || reqTarget === '@electron-forge/plugin-fuses') {
          hasFusesConfig = true;
        }
      }

      // Main-process CSP via session.webRequest.onHeadersReceived(...)
      if (methodName === 'onHeadersReceived') {
        cspCount += extractCspFromHeadersReceived(node, filePath, options, findings);
      }

      // Navigation guards: setWindowOpenHandler / webContents.on('will-navigate', ...)
      if (methodName === 'setWindowOpenHandler') {
        hasNavigationGuard = true;
      }
      if (methodName === 'on' || methodName === 'once') {
        const eventName = getStaticString(node.arguments[0]);
        if (eventName === 'will-navigate' || eventName === 'new-window') {
          hasNavigationGuard = true;
        }
      }

      // contextBridge.exposeInMainWorld(...)
      if (isMemberNamed(node.callee, 'contextBridge', 'exposeInMainWorld')) {
        inspectContextBridgeExposure(node, filePath, findings);
      }

      // ipcMain.handle(...) / ipcMain.on(...)
      if (
        isMemberNamed(node.callee, 'ipcMain', 'handle') ||
        isMemberNamed(node.callee, 'ipcMain', 'on')
      ) {
        inspectIpcMainHandler(node, filePath, findings);
      }

      // shell.openExternal(...)
      if (isMemberNamed(node.callee, 'shell', 'openExternal')) {
        const urlArg = node.arguments[0];
        if (urlArg) {
          const staticUrl = getStaticString(urlArg);
          if (staticUrl !== null) {
            if (!/^https:\/\/|^mailto:/i.test(staticUrl)) {
              findings.push(
                makeFinding(
                  'electron-unsafe-open-external',
                  `\`shell.openExternal\` called with non-HTTPS static URL "${staticUrl}".`,
                  filePath,
                  node,
                  `shell.openExternal('${staticUrl}')`,
                ),
              );
            }
          } else {
            const enclosing = findEnclosingFunction(ancestors) ?? ast;
            if (!hasUrlProtocolValidation(enclosing)) {
              findings.push(
                makeFinding(
                  'electron-unsafe-open-external',
                  '`shell.openExternal` called with dynamic input without visible URL protocol allowlist validation.',
                  filePath,
                  node,
                  'shell.openExternal(<dynamic>)',
                ),
              );
            }
          }
        }
      }

      // flipFuses(binaryPath, { ... })
      if (methodName === 'flipFuses') {
        hasFusesConfig = true;
        const fuseObj = node.arguments.find((arg): arg is TSESTree.ObjectExpression => arg.type === 'ObjectExpression');
        if (fuseObj) {
          inspectFusesObject(fuseObj, filePath, findings);
        }
      }
    }

    // new BrowserWindow({ webPreferences: { ... } }) / new BrowserView / new WebContentsView / new FusesPlugin
    if (node.type === 'NewExpression') {
      const ctorName =
        node.callee.type === 'Identifier'
          ? node.callee.name
          : node.callee.type === 'MemberExpression' &&
              !node.callee.computed &&
              node.callee.property.type === 'Identifier'
            ? node.callee.property.name
            : null;

      if (ctorName === 'BrowserWindow' || ctorName === 'BrowserView' || ctorName === 'WebContentsView') {
        usesElectron = true;
        hasBrowserWindow = true;
        const firstArg = node.arguments[0];
        if (firstArg?.type === 'ObjectExpression') {
          for (const prop of firstArg.properties) {
            if (prop.type !== 'Property') continue;
            const keyName = getPropertyName(prop.key, prop.computed);
            if (keyName === 'webPreferences' && prop.value.type === 'ObjectExpression') {
              inspectWebPreferences(prop.value, filePath, findings);
            }
          }
        }
      }

      if (ctorName === 'FusesPlugin') {
        hasFusesConfig = true;
        const firstArg = node.arguments[0];
        if (firstArg?.type === 'ObjectExpression') {
          inspectFusesObject(firstArg, filePath, findings);
        }
      }
    }
  });

  return {
    findings,
    cspCount,
    usesElectron,
    hasBrowserWindow,
    hasNavigationGuard,
    hasFusesConfig,
  };
}
