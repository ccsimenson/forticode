import { RULES } from '../rules.js';
import type { ScanReport, Severity } from '../types.js';

type SarifLevel = 'error' | 'warning' | 'note';

function toSarifLevel(severity: Severity): SarifLevel {
  switch (severity) {
    case 'critical':
    case 'high':
      return 'error';
    case 'medium':
      return 'warning';
    case 'low':
    case 'info':
      return 'note';
  }
}

/**
 * Format a FortiCode ScanReport as SARIF 2.1.0 JSON for GitHub Code Scanning and CI pipelines.
 */
export function formatSarifReport(report: ScanReport): string {
  const usedRuleIds = new Set(report.findings.map((f) => f.ruleId));
  const rules = Array.from(usedRuleIds)
    .map((id) => RULES[id])
    .filter((r): r is NonNullable<typeof r> => r !== undefined)
    .map((rule) => ({
      id: rule.id,
      name: rule.id,
      shortDescription: { text: rule.title },
      fullDescription: { text: rule.description },
      helpUri: rule.docsUrl,
      help: {
        text: rule.remediation,
      },
      defaultConfiguration: {
        level: toSarifLevel(rule.severity),
      },
      properties: {
        category: rule.category,
        severity: rule.severity,
        tags: ['security', 'electron', rule.category],
      },
    }));

  const results = report.findings.map((finding) => {
    const region: Record<string, number> = {};
    if (finding.location.line !== undefined) {
      region.startLine = finding.location.line;
    }
    if (finding.location.column !== undefined) {
      region.startColumn = finding.location.column;
    }

    const physicalLocation: Record<string, unknown> = {
      artifactLocation: {
        uri: finding.location.file,
      },
    };
    if (Object.keys(region).length > 0) {
      physicalLocation.region = region;
    }

    return {
      ruleId: finding.ruleId,
      level: toSarifLevel(finding.severity),
      message: {
        text: `${finding.message} Fix: ${finding.remediation}`,
      },
      locations: [{ physicalLocation }],
      properties: {
        severity: finding.severity,
        category: finding.category,
        ...(finding.snippet ? { snippet: finding.snippet } : {}),
      },
    };
  });

  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: report.tool.name,
            version: report.tool.version,
            informationUri: 'https://github.com/ccsimenson/forticode',
            rules,
          },
        },
        results,
      },
    ],
  };

  return JSON.stringify(sarif, null, 2);
}
