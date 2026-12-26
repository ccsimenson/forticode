import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import { analyzeCsp } from '../csp/analyzer.js';
import { getRule } from '../rules.js';
import type { Finding } from '../types.js';

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;
type TextNode = DefaultTreeAdapterTypes.TextNode;

const NON_EXECUTABLE_SCRIPT_TYPES = new Set([
  'application/json',
  'application/ld+json',
  'importmap',
  'speculationrules',
  'text/plain',
  'text/html',
  'text/template',
]);

const URL_ATTRIBUTES = new Set(['href', 'src', 'action', 'formaction', 'xlink:href']);

const INSECURE_WEBVIEW_ATTRS = new Map<string, string>([
  ['nodeintegration', 'enables Node.js integration inside <webview>'],
  ['nodeintegrationinsubframes', 'enables Node.js integration in <webview> subframes'],
  ['allowpopups', 'permits <webview> to open new popups'],
  ['disablewebsecurity', 'disables webSecurity inside <webview>'],
]);

export interface HtmlAnalysisResult {
  findings: Finding[];
  cspCount: number;
}

export interface AnalyzeHtmlOptions {
  allowDevLocalhost?: boolean;
}

function isElement(node: Node): node is Element {
  return 'tagName' in node && 'attrs' in node;
}

function isTextNode(node: Node): node is TextNode {
  return node.nodeName === '#text' && 'value' in node;
}

function getAttr(el: Element, name: string): string | undefined {
  const lower = name.toLowerCase();
  const attr = el.attrs.find((a) => a.name.toLowerCase() === lower);
  return attr?.value;
}

function makeFinding(
  ruleId: string,
  message: string,
  file: string,
  line?: number,
  column?: number,
  snippet?: string,
): Finding {
  const rule = getRule(ruleId);
  return {
    ruleId: rule.id,
    severity: rule.severity,
    category: rule.category,
    message,
    remediation: rule.remediation,
    location: { file, line, column },
    snippet,
  };
}

/**
 * Analyze an HTML file for CSP <meta> tags, inline scripts, inline event handlers,
 * `javascript:` URIs, and insecure `<webview>` attributes.
 */
export function analyzeHtml(
  content: string,
  filePath: string,
  options: AnalyzeHtmlOptions = {},
): HtmlAnalysisResult {
  const doc = parse(content, { sourceCodeLocationInfo: true });
  const findings: Finding[] = [];
  let cspCount = 0;

  function visit(node: Node): void {
    if (isElement(node)) {
      const tag = node.tagName.toLowerCase();
      const loc = node.sourceCodeLocation;
      const line = loc?.startLine;
      const col = loc?.startCol;

      // 1. <meta http-equiv="Content-Security-Policy" content="...">
      if (tag === 'meta') {
        const httpEquiv = getAttr(node, 'http-equiv')?.trim().toLowerCase();
        if (httpEquiv === 'content-security-policy') {
          cspCount += 1;
          const policy = getAttr(node, 'content') ?? '';
          const cspFindings = analyzeCsp(policy, {
            location: { file: filePath, line, column: col },
            allowDevLocalhost: options.allowDevLocalhost,
          });
          findings.push(...cspFindings);
        }
      }

      // 2. Inline <script> blocks (without src)
      if (tag === 'script') {
        const src = getAttr(node, 'src');
        const typeAttr = getAttr(node, 'type')?.trim().toLowerCase();
        const isNonExecutable = typeAttr !== undefined && NON_EXECUTABLE_SCRIPT_TYPES.has(typeAttr);

        if (!src && !isNonExecutable) {
          const textContent = node.childNodes
            .filter(isTextNode)
            .map((t) => t.value)
            .join('')
            .trim();

          if (textContent.length > 0) {
            const preview = textContent.split('\n')[0]?.slice(0, 80);
            findings.push(
              makeFinding(
                'html-inline-script',
                'Inline executable <script> block detected in HTML.',
                filePath,
                line,
                col,
                preview,
              ),
            );
          }
        }
      }

      // 3. Inline event handlers & javascript: URIs
      for (const attr of node.attrs) {
        const attrName = attr.name.toLowerCase();
        const attrLoc = loc?.attrs?.[attrName];
        const attrLine = attrLoc?.startLine ?? line;
        const attrCol = attrLoc?.startCol ?? col;

        if (/^on[a-z]+$/.test(attrName)) {
          findings.push(
            makeFinding(
              'html-inline-event-handler',
              `Inline event handler attribute "${attr.name}" on <${tag}> violates strict CSP.`,
              filePath,
              attrLine,
              attrCol,
              `${attr.name}="${attr.value.slice(0, 60)}"`,
            ),
          );
        }

        if (URL_ATTRIBUTES.has(attrName) && /^\s*javascript:/i.test(attr.value)) {
          findings.push(
            makeFinding(
              'html-javascript-uri',
              `Attribute "${attr.name}" on <${tag}> uses a "javascript:" URI.`,
              filePath,
              attrLine,
              attrCol,
              `${attr.name}="${attr.value.slice(0, 60)}"`,
            ),
          );
        }
      }

      // 4. Insecure <webview> attributes
      if (tag === 'webview') {
        for (const attr of node.attrs) {
          const attrName = attr.name.toLowerCase();
          const reason = INSECURE_WEBVIEW_ATTRS.get(attrName);
          if (!reason) continue;

          // HTML boolean attributes: false/off explicitly disables, empty string or "true"/"on" enables
          const valLower = attr.value.trim().toLowerCase();
          if (valLower === 'false' || valLower === 'off' || valLower === 'no') continue;

          const attrLoc = loc?.attrs?.[attrName];
          findings.push(
            makeFinding(
              'html-webview-insecure',
              `<webview> attribute "${attr.name}" ${reason}.`,
              filePath,
              attrLoc?.startLine ?? line,
              attrLoc?.startCol ?? col,
              `<webview ${attr.name}${attr.value ? `="${attr.value}"` : ''}>`,
            ),
          );
        }
      }
    }

    if ('childNodes' in node && Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) {
        visit(child);
      }
    }
  }

  visit(doc);

  return { findings, cspCount };
}
