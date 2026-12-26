import type { ScanReport } from '../types.js';

/**
 * Format a FortiCode ScanReport as pretty-printed JSON.
 */
export function formatJsonReport(report: ScanReport): string {
  return JSON.stringify(report, null, 2);
}
