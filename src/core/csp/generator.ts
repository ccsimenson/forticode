import type { CspGenerateOptions, CspOutputFormat } from '../types.js';

/**
 * Generate a secure baseline Content Security Policy tailored for Electron apps.
 */
export function generateBaselineCsp(options: CspGenerateOptions = {}): string {
  const preset = options.preset ?? 'strict';
  const selfSource = options.customProtocol
    ? `'self' ${options.customProtocol.endsWith(':') ? options.customProtocol : `${options.customProtocol}:`}`
    : "'self'";

  const connectSources = [selfSource, ...(options.connectSrc ?? [])];
  const imgSources = [selfSource, 'data:', ...(options.imgSrc ?? [])];

  let styleSources = [selfSource];
  if (preset === 'react') {
    // Many component libraries inject style attributes; keep script-src strictly 'self'.
    styleSources = [selfSource, "'unsafe-inline'"];
  } else if (preset === 'vite') {
    // Production Vite bundles emit static CSS/JS without needing unsafe-inline.
    styleSources = [selfSource];
  }

  const directives = [
    "default-src 'none'",
    `script-src ${selfSource}`,
    `style-src ${styleSources.join(' ')}`,
    `img-src ${imgSources.join(' ')}`,
    `font-src ${selfSource}`,
    `connect-src ${connectSources.join(' ')}`,
    "object-src 'none'",
    `base-uri ${selfSource}`,
    `form-action ${selfSource}`,
    "frame-ancestors 'none'",
  ];

  return directives.join('; ');
}

/**
 * Format a CSP policy string for direct use as a raw string, HTML <meta> tag,
 * or Electron main-process `session.defaultSession.webRequest.onHeadersReceived` snippet.
 */
export function formatCspSnippet(policy: string, format: CspOutputFormat = 'raw'): string {
  if (format === 'raw') {
    return policy;
  }

  if (format === 'meta') {
    const escaped = policy.replace(/"/g, '&quot;');
    return `<meta http-equiv="Content-Security-Policy" content="${escaped}" />`;
  }

  const escapedSingle = policy.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  return [
    "import { session } from 'electron';",
    '',
    'session.defaultSession.webRequest.onHeadersReceived((details, callback) => {',
    '  callback({',
    '    responseHeaders: {',
    '      ...details.responseHeaders,',
    `      'Content-Security-Policy': ['${escapedSingle}'],`,
    '    },',
    '  });',
    '});',
  ].join('\n');
}
