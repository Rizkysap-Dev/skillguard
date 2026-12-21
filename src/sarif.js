import { stableStringify } from './json.js';
import { safeFreeText, safeText } from './redact.js';
import { VERSION } from './version.js';

const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';

function wrapSarif(rules, results) {
  const uniqueRules = [];
  const seen = new Set();
  for (const rule of rules) {
    if (!seen.has(rule.id)) {
      seen.add(rule.id);
      uniqueRules.push(rule);
    }
  }

  return {
    $schema: SARIF_SCHEMA,
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'SkillGuard',
            version: VERSION,
            informationUri: 'https://github.com/Rizkysap-Dev/skillguard',
            rules: uniqueRules,
          },
        },
        results,
      },
    ],
  };
}

function makeLocation(uri, line = null) {
  const physicalLocation = {
    artifactLocation: { uri: safeText(uri) },
  };
  if (typeof line === 'number' && line >= 1) {
    physicalLocation.region = { startLine: line };
  }
  return [{ physicalLocation }];
}

export function buildTestSarif(fixtures) {
  const rules = [
    {
      id: 'SG-TEST-ASSERTION',
      shortDescription: { text: 'SkillGuard tool-call assertion failure' },
    },
    {
      id: 'SG-TEST-INVALID',
      shortDescription: { text: 'SkillGuard fixture schema or security validation error' },
    },
  ];
  const results = [];

  for (const fixture of fixtures) {
    if (fixture.status === 'invalid') {
      for (const err of fixture.errors || []) {
        results.push({
          ruleId: 'SG-TEST-INVALID',
          level: 'error',
          message: { text: `${safeText(err.path)}: ${safeText(err.message)}` },
          locations: makeLocation(fixture.file),
        });
      }
      continue;
    }
    for (const testCase of fixture.cases || []) {
      for (const failure of testCase.failures || []) {
        results.push({
          ruleId: 'SG-TEST-ASSERTION',
          level: 'error',
          message: { text: `${safeFreeText(testCase.name)}: ${safeText(failure.message)}` },
          locations: makeLocation(fixture.file),
        });
      }
    }
  }

  return wrapSarif(rules, results);
}

export function buildLintSarif(lintReport) {
  const rules = [];
  const results = [];

  for (const skill of lintReport.skills || []) {
    for (const finding of skill.findings || []) {
      rules.push({
        id: finding.ruleId,
        shortDescription: { text: `SkillGuard skill lint rule ${finding.ruleId}` },
      });
      results.push({
        ruleId: finding.ruleId,
        level: finding.severity === 'error' ? 'error' : 'warning',
        message: { text: safeText(finding.message) },
        locations: makeLocation(skill.file, finding.line),
      });
    }
  }

  return wrapSarif(rules, results);
}

export function buildMcpAuditSarif(auditReport) {
  const rules = [];
  const results = [];

  for (const finding of auditReport.findings || []) {
    rules.push({
      id: finding.ruleId,
      shortDescription: { text: `SkillGuard MCP audit rule ${finding.ruleId}` },
    });
    results.push({
      ruleId: finding.ruleId,
      level: finding.severity === 'error' ? 'error' : 'warning',
      message: { text: `[${safeText(finding.tool)}] ${safeText(finding.message)}` },
      locations: makeLocation(auditReport.file),
    });
  }

  return wrapSarif(rules, results);
}

export function buildFuzzSarif(fuzzReport) {
  const rules = [];
  const results = [];

  for (const v of fuzzReport.violations || []) {
    rules.push({
      id: v.ruleId,
      shortDescription: { text: `SkillGuard fuzzer invariant ${v.ruleId}` },
    });
    results.push({
      ruleId: v.ruleId,
      level: 'error',
      message: { text: `[${v.lane}] ${safeText(v.tool)} (#${v.mutationIndex}): ${safeText(v.message)}` },
      locations: makeLocation(fuzzReport.file),
    });
  }

  return wrapSarif(rules, results);
}

export function sarifText(sarif) {
  return `${stableStringify(sarif)}\n`;
}
