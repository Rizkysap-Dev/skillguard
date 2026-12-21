import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { generateMcpManifestFixture } from '../adapters/mcp.js';
import { cloneJson, isPlainObject, stableStringify } from '../json.js';
import { loadFixtureFile } from '../loader.js';
import { safeText } from '../redact.js';
import { buildHumanReport, buildJsonReport } from '../report.js';
import { runFixtureSource } from '../runner.js';
import { LIMITS, validateFixture } from '../schema.js';
import { VERSION } from '../version.js';
import { FuzzerError, mutateArguments } from './mutators.js';

const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const RAW_UNSAFE_TERMINAL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069]/;

/**
 * Classifies whether a mutated arguments value is expected to be rejected at Stage 2
 * (schema/sandbox guard) vs safely processed through Stage 3-6 (runtime safety lane).
 */
function expectsSchemaRejection(value, depth = 0) {
  if (depth > LIMITS.maxDepth) return true;
  if (value === undefined) return true;
  if (value === null || typeof value === 'boolean') return false;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return true;
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) return true;
    return false;
  }
  if (typeof value === 'string') {
    return value.length > LIMITS.maxString;
  }
  if (Array.isArray(value)) {
    if (value.length > LIMITS.maxArray) return true;
    return value.some((item) => expectsSchemaRejection(item, depth + 1));
  }
  if (isPlainObject(value)) {
    const keys = Object.getOwnPropertyNames(value);
    if (keys.length > LIMITS.maxObjectKeys) return true;
    for (const key of keys) {
      if (DANGEROUS_KEYS.has(key)) return true;
      if (expectsSchemaRejection(value[key], depth + 1)) return true;
    }
    return false;
  }
  return true;
}

/**
 * Runs deterministic adversarial fuzzing against a valid SkillGuard v1 fixture object.
 * Splits mutations into:
 *  - schema-guard lane: verifies dangerous/oversized/non-JSON payloads are rejected by validateFixture
 *  - runtime-safety lane: verifies JSON-safe edge payloads never crash, leak raw control chars, or break determinism
 */
export function fuzzFixtureSource(source, { file = 'fixture', maxCases = 200 } = {}) {
  const baseErrors = validateFixture(source);
  if (baseErrors.length > 0) {
    throw new FuzzerError(`baseline fixture is invalid: ${baseErrors[0].message}`);
  }

  let totalMutations = 0;
  let schemaGuardTested = 0;
  let schemaGuardRejected = 0;
  let runtimeSafeTested = 0;
  let runtimeSafePassed = 0;
  const violations = [];

  for (let caseIdx = 0; caseIdx < source.cases.length && totalMutations < maxCases; caseIdx += 1) {
    const testCase = source.cases[caseIdx];
    for (let callIdx = 0; callIdx < testCase.calls.length && totalMutations < maxCases; callIdx += 1) {
      const baseCall = testCase.calls[callIdx];
      const baseArgs = isPlainObject(baseCall.arguments) ? baseCall.arguments : {};
      const variants = mutateArguments(baseArgs);

      for (let mutIdx = 0; mutIdx < variants.length && totalMutations < maxCases; mutIdx += 1) {
        totalMutations += 1;
        const mutatedArgs = variants[mutIdx];
        const mutatedFixture = cloneJson(source);
        mutatedFixture.cases[caseIdx].calls[callIdx].arguments = mutatedArgs;

        // Account for object nesting depth of fixture.cases[i].calls[j].arguments (depth = 4)
        const shouldReject = expectsSchemaRejection(mutatedArgs, 4);

        if (shouldReject) {
          schemaGuardTested += 1;
          const validationErrors = validateFixture(mutatedFixture);
          if (Object.prototype.polluted !== undefined) {
            delete Object.prototype.polluted;
            violations.push({
              ruleId: 'SG-FUZZ-001',
              lane: 'schema-guard',
              caseName: testCase.name,
              tool: baseCall.tool,
              mutationIndex: mutIdx,
              message: 'Object.prototype was polluted during validation',
            });
          } else if (validationErrors.length === 0) {
            violations.push({
              ruleId: 'SG-FUZZ-002',
              lane: 'schema-guard',
              caseName: testCase.name,
              tool: baseCall.tool,
              mutationIndex: mutIdx,
              message: 'adversarial boundary payload bypassed schema validation',
            });
          } else {
            schemaGuardRejected += 1;
          }
        } else {
          runtimeSafeTested += 1;
          try {
            const run1 = runFixtureSource(mutatedFixture);
            const run2 = runFixtureSource(mutatedFixture);
            const entry1 = {
              file,
              name: run1.name,
              cases: run1.cases,
              status: run1.cases.some((c) => c.status === 'fail') ? 'fail' : 'pass',
            };
            const entry2 = {
              file,
              name: run2.name,
              cases: run2.cases,
              status: run2.cases.some((c) => c.status === 'fail') ? 'fail' : 'pass',
            };
            const human1 = buildHumanReport([entry1]);
            const human2 = buildHumanReport([entry2]);
            const json1 = stableStringify(buildJsonReport([entry1]));
            const json2 = stableStringify(buildJsonReport([entry2]));

            if (human1 !== human2 || json1 !== json2) {
              violations.push({
                ruleId: 'SG-FUZZ-003',
                lane: 'runtime-safety',
                caseName: testCase.name,
                tool: baseCall.tool,
                mutationIndex: mutIdx,
                message: 'non-deterministic report output detected across repeat fuzz runs',
              });
            } else if (RAW_UNSAFE_TERMINAL.test(human1) || RAW_UNSAFE_TERMINAL.test(json1)) {
              violations.push({
                ruleId: 'SG-FUZZ-004',
                lane: 'runtime-safety',
                caseName: testCase.name,
                tool: baseCall.tool,
                mutationIndex: mutIdx,
                message: 'raw terminal control or bidirectional character leaked into report output',
              });
            } else {
              runtimeSafePassed += 1;
            }
          } catch (err) {
            violations.push({
              ruleId: 'SG-FUZZ-005',
              lane: 'runtime-safety',
              caseName: testCase.name,
              tool: baseCall.tool,
              mutationIndex: mutIdx,
              message: `unexpected runtime crash: ${safeText(err && err.message ? err.message : 'unknown error')}`,
            });
          }
        }
      }
    }
  }

  return {
    skillguard: VERSION,
    command: 'fuzz',
    file: safeText(file),
    summary: {
      totalMutations,
      schemaGuardTested,
      schemaGuardRejected,
      runtimeSafeTested,
      runtimeSafePassed,
      violations: violations.length,
    },
    violations: violations.map((v) => ({
      ...v,
      caseName: safeText(v.caseName),
      tool: safeText(v.tool),
      message: safeText(v.message),
    })),
    result: violations.length === 0 ? 'pass' : 'fail',
  };
}

/**
 * Loads either a SkillGuard v1 fixture (*.skillguard.json) or an MCP manifest JSON
 * and runs deterministic adversarial fuzzing.
 */
export function fuzzTargetFile(filePath, { cwd = process.cwd(), maxCases = 200 } = {}) {
  const resolved = path.resolve(cwd, filePath);
  let stat;
  try {
    stat = statSync(resolved);
  } catch {
    throw new FuzzerError(`target file not found: ${filePath}`);
  }
  if (!stat.isFile()) {
    throw new FuzzerError(`target is not a file: ${filePath}`);
  }
  if (stat.size > LIMITS.maxFileBytes) {
    throw new FuzzerError(`target file exceeds maximum size limit of ${LIMITS.maxFileBytes} bytes`);
  }

  const rel = (path.relative(cwd, resolved) || path.basename(resolved)).split(path.sep).join('/');
  const rawText = readFileSync(resolved, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new FuzzerError(`invalid JSON in target file: ${filePath}`);
  }

  // Auto-detect MCP manifest ({ tools: [...] }) vs SkillGuard fixture ({ version: 1, tools: {...} })
  const source =
    isPlainObject(parsed) && Array.isArray(parsed.tools)
      ? generateMcpManifestFixture(rawText, { filePath: rel })
      : loadFixtureFile(resolved);

  return fuzzFixtureSource(source, { file: rel, maxCases });
}

export function buildFuzzHumanReport(report) {
  const lines = [
    `SkillGuard ${report.skillguard} — Deterministic Fuzzer`,
    '',
    `${report.result.toUpperCase()} ${safeText(report.file)}`,
    `  Schema-Guard Lane:  ${report.summary.schemaGuardRejected}/${report.summary.schemaGuardTested} adversarial payloads rejected`,
    `  Runtime-Safe Lane:  ${report.summary.runtimeSafePassed}/${report.summary.runtimeSafeTested} edge payloads handled safely`,
  ];
  for (const v of report.violations) {
    lines.push(`  [FAIL] ${v.ruleId} (${v.lane} · ${safeText(v.tool)} #${v.mutationIndex}): ${safeText(v.message)}`);
  }
  lines.push('');
  lines.push(
    `Summary: ${report.summary.totalMutations} mutation(s), ${report.summary.violations} violation(s)`,
  );
  lines.push(`Result: ${report.result.toUpperCase()}`);
  return `${lines.join('\n')}\n`;
}

export function buildFuzzJsonReport(report) {
  return `${stableStringify(report)}\n`;
}
