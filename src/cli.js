#!/usr/bin/env node
import { readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpAdapterError, initMcpFixture } from './adapters/mcp.js';
import { AdapterError, initSkillFixture } from './adapters/skill.js';
import { FuzzerError } from './fuzzer/mutators.js';
import { buildFuzzHumanReport, buildFuzzJsonReport, fuzzTargetFile } from './fuzzer/runner.js';
import {
  McpAuditError,
  auditMcpManifestFile,
  buildMcpAuditHumanReport,
  buildMcpAuditJsonReport,
} from './lint/mcp-auditor.js';
import {
  SkillLintError,
  buildLintHumanReport,
  buildLintJsonReport,
  lintSkillPath,
} from './lint/skill-linter.js';
import { FixtureLoadError, loadFixtureFile } from './loader.js';
import { startMcpStdioServer } from './mcp/server.js';
import { safeFreeText } from './redact.js';
import { buildHumanReport, exitCodeOf, jsonReportText } from './report.js';
import { ValidationError, runFixtureSource } from './runner.js';
import {
  buildFuzzSarif,
  buildLintSarif,
  buildMcpAuditSarif,
  buildTestSarif,
  sarifText,
} from './sarif.js';
import { TraceLoadError, loadTraceFile } from './trace.js';
import { VERSION } from './version.js';

const USAGE = `Usage: skillguard test <path> [--trace <file>] [--json | --format <human|json|sarif>]
       skillguard init --from-skill <path> [--out <file>]
       skillguard init --from-mcp <path> [--out <file>]
       skillguard lint <path> [--strict] [--max-tokens <n>] [--json | --format <human|json|sarif>]
       skillguard audit-mcp <manifest.json> [--strict] [--max-tokens <n>] [--json | --format <human|json|sarif>]
       skillguard fuzz <target> [--max-cases <n>] [--json | --format <human|json|sarif>]
       skillguard mcp
       skillguard --version
       skillguard --help

Deterministic, zero-LLM test runner, static security linter, fuzzer, and MCP
server for Agent Skills (SKILL.md) and Model Context Protocol (MCP) tools.

Exit codes: 0 all passed, 1 test/audit failure, 2 invalid input or usage.`;

const FORMATS = new Set(['human', 'json', 'sarif']);

export class UsageError extends Error {}

function displayPath(absolute) {
  const relative = path.relative(process.cwd(), absolute);
  return (relative || path.basename(absolute)).split(path.sep).join('/');
}

function walkFixtures(dir, out) {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((left, right) => {
    if (left.name < right.name) return -1;
    if (left.name > right.name) return 1;
    return 0;
  });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFixtures(full, out);
    else if (entry.isFile() && entry.name.endsWith('.skillguard.json')) out.push(full);
  }
}

function collectFixtures(target) {
  let stat;
  try {
    stat = statSync(target);
  } catch {
    throw new UsageError(`path not found: ${target}`);
  }
  if (stat.isFile()) return [path.resolve(target)];
  if (!stat.isDirectory()) throw new UsageError(`not a file or directory: ${target}`);
  const files = [];
  walkFixtures(path.resolve(target), files);
  if (files.length === 0) throw new UsageError(`no *.skillguard.json fixtures found in ${target}`);
  return files.sort();
}

function runFixture(file, trace) {
  const entry = { file: displayPath(file) };
  try {
    const source = loadFixtureFile(file);
    const result = runFixtureSource(source, { trace });
    entry.name = result.name;
    entry.cases = result.cases;
    entry.status = result.cases.some((testCase) => testCase.status === 'fail') ? 'fail' : 'pass';
  } catch (cause) {
    entry.status = 'invalid';
    if (cause instanceof ValidationError) {
      entry.errors = cause.errors;
    } else if (cause instanceof FixtureLoadError) {
      entry.errors = [{ path: 'fixture', message: cause.message }];
    } else {
      entry.errors = [{ path: 'fixture', message: 'internal error while running fixture' }];
    }
  }
  return entry;
}

function parsePositiveInt(raw, flagName) {
  if (!/^\d+$/.test(String(raw))) {
    throw new UsageError(`${flagName} must be a positive integer`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new UsageError(`${flagName} must be a positive integer`);
  }
  return value;
}

function parseFormatFlag(args, index) {
  const next = args[index + 1];
  if (next === undefined) throw new UsageError('missing value for --format');
  if (!FORMATS.has(next)) {
    throw new UsageError(`unknown format: ${next} (expected human, json, or sarif)`);
  }
  return next;
}

function handleInit(args) {
  let fromSkill = null;
  let fromMcp = null;
  let outPath = null;
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--from-skill') {
      i += 1;
      if (i >= args.length) throw new UsageError('missing value for --from-skill');
      fromSkill = args[i];
    } else if (arg === '--from-mcp') {
      i += 1;
      if (i >= args.length) throw new UsageError('missing value for --from-mcp');
      fromMcp = args[i];
    } else if (arg === '--out') {
      i += 1;
      if (i >= args.length) throw new UsageError('missing value for --out');
      outPath = args[i];
    } else if (arg.startsWith('-')) {
      throw new UsageError(`unknown option: ${arg}`);
    } else {
      throw new UsageError(`unexpected argument: ${arg}`);
    }
  }
  if (fromSkill && fromMcp) {
    throw new UsageError('cannot specify both --from-skill and --from-mcp');
  }
  if (!fromSkill && !fromMcp) {
    throw new UsageError('missing --from-skill <path> or --from-mcp <path>');
  }

  try {
    const result = fromMcp
      ? initMcpFixture({ manifestPath: fromMcp, outputPath: outPath })
      : initSkillFixture({ skillPath: fromSkill, outputPath: outPath });
    const displayOut = displayPath(result.outputPath);
    return { text: `Created fixture: ${displayOut}\n`, code: 0 };
  } catch (cause) {
    if (cause instanceof AdapterError || cause instanceof McpAdapterError) {
      throw new UsageError(cause.message);
    }
    throw cause;
  }
}

function handleLint(args) {
  let target = null;
  let format = 'human';
  let strict = false;
  let maxTokens = 4000;

  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json') {
      format = 'json';
    } else if (arg === '--format') {
      format = parseFormatFlag(args, i);
      i += 1;
    } else if (arg === '--strict') {
      strict = true;
    } else if (arg === '--max-tokens') {
      i += 1;
      if (i >= args.length) throw new UsageError('missing value for --max-tokens');
      maxTokens = parsePositiveInt(args[i], '--max-tokens');
    } else if (arg.startsWith('-')) {
      throw new UsageError(`unknown option: ${arg}`);
    } else if (target === null) {
      target = arg;
    } else {
      throw new UsageError('only one target path may be linted per run');
    }
  }
  if (target === null) throw new UsageError('missing SKILL.md or directory path');

  try {
    const report = lintSkillPath(target, { strict, maxTokens });
    const text =
      format === 'sarif'
        ? sarifText(buildLintSarif(report))
        : format === 'json'
          ? buildLintJsonReport(report)
          : buildLintHumanReport(report);
    return { text, code: report.result === 'pass' ? 0 : 1 };
  } catch (cause) {
    if (cause instanceof SkillLintError) throw new UsageError(cause.message);
    throw cause;
  }
}

function handleAuditMcp(args) {
  let target = null;
  let format = 'human';
  let strict = false;
  let maxTotalTokens = 4000;

  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json') {
      format = 'json';
    } else if (arg === '--format') {
      format = parseFormatFlag(args, i);
      i += 1;
    } else if (arg === '--strict') {
      strict = true;
    } else if (arg === '--max-tokens') {
      i += 1;
      if (i >= args.length) throw new UsageError('missing value for --max-tokens');
      maxTotalTokens = parsePositiveInt(args[i], '--max-tokens');
    } else if (arg.startsWith('-')) {
      throw new UsageError(`unknown option: ${arg}`);
    } else if (target === null) {
      target = arg;
    } else {
      throw new UsageError('only one MCP manifest path may be audited per run');
    }
  }
  if (target === null) throw new UsageError('missing MCP manifest path');

  try {
    const report = auditMcpManifestFile(target, { strict, maxTotalTokens });
    const text =
      format === 'sarif'
        ? sarifText(buildMcpAuditSarif(report))
        : format === 'json'
          ? buildMcpAuditJsonReport(report)
          : buildMcpAuditHumanReport(report);
    return { text, code: report.result === 'pass' ? 0 : 1 };
  } catch (cause) {
    if (cause instanceof McpAuditError) throw new UsageError(cause.message);
    throw cause;
  }
}

function handleFuzz(args) {
  let target = null;
  let format = 'human';
  let maxCases = 200;

  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json') {
      format = 'json';
    } else if (arg === '--format') {
      format = parseFormatFlag(args, i);
      i += 1;
    } else if (arg === '--max-cases') {
      i += 1;
      if (i >= args.length) throw new UsageError('missing value for --max-cases');
      maxCases = parsePositiveInt(args[i], '--max-cases');
    } else if (arg.startsWith('-')) {
      throw new UsageError(`unknown option: ${arg}`);
    } else if (target === null) {
      target = arg;
    } else {
      throw new UsageError('only one target path may be fuzzed per run');
    }
  }
  if (target === null) throw new UsageError('missing fixture or MCP manifest path');

  try {
    const report = fuzzTargetFile(target, { maxCases });
    const text =
      format === 'sarif'
        ? sarifText(buildFuzzSarif(report))
        : format === 'json'
          ? buildFuzzJsonReport(report)
          : buildFuzzHumanReport(report);
    return { text, code: report.result === 'pass' ? 0 : 1 };
  } catch (cause) {
    if (
      cause instanceof FuzzerError ||
      cause instanceof FixtureLoadError ||
      cause instanceof McpAdapterError
    ) {
      throw new UsageError(cause.message);
    }
    throw cause;
  }
}

function handleTest(args) {
  let target = null;
  let format = 'human';
  let tracePath = null;

  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json') {
      format = 'json';
    } else if (arg === '--format') {
      format = parseFormatFlag(args, i);
      i += 1;
    } else if (arg === '--trace') {
      i += 1;
      if (i >= args.length) throw new UsageError('missing value for --trace');
      tracePath = args[i];
    } else if (arg.startsWith('-')) {
      throw new UsageError(`unknown option: ${arg}`);
    } else if (target === null) {
      target = arg;
    } else {
      throw new UsageError('only one fixture path may be tested per run');
    }
  }
  if (target === null) throw new UsageError('missing fixture path');

  let trace = null;
  if (tracePath !== null) {
    try {
      trace = loadTraceFile(tracePath);
    } catch (cause) {
      if (cause instanceof TraceLoadError) throw new UsageError(cause.message);
      throw cause;
    }
  }

  const fixtures = collectFixtures(target).map((file) => runFixture(file, trace));
  const text =
    format === 'sarif'
      ? sarifText(buildTestSarif(fixtures))
      : format === 'json'
        ? jsonReportText(fixtures)
        : buildHumanReport(fixtures);
  const code = exitCodeOf({ result: deriveResult(fixtures) });
  return { text, code };
}

export function main(argv) {
  const args = [...argv];
  if (args[0] === '--version' || args[0] === '-v') {
    return { text: `skillguard ${VERSION}\n`, code: 0 };
  }
  if (args.length === 0) throw new UsageError('missing command');
  if (args[0] === '--help' || args[0] === '-h') {
    return { text: `${USAGE}\n`, code: 0 };
  }
  if (args[0] === 'init') return handleInit(args);
  if (args[0] === 'lint') return handleLint(args);
  if (args[0] === 'audit-mcp') return handleAuditMcp(args);
  if (args[0] === 'fuzz') return handleFuzz(args);
  if (args[0] === 'test') return handleTest(args);
  if (args[0] === 'mcp') {
    if (args.length > 1) throw new UsageError(`unexpected argument: ${args[1]}`);
    return { mode: 'mcp-stdio', code: 0, text: '' };
  }

  throw new UsageError(`unknown command: ${args[0]}`);
}

function deriveResult(fixtures) {
  if (fixtures.some((fixture) => fixture.status === 'invalid')) return 'invalid';
  if (fixtures.some((fixture) => fixture.status === 'fail')) return 'fail';
  return 'pass';
}

if (process.argv[1] && isSameFile(process.argv[1], fileURLToPath(import.meta.url))) {
  try {
    const outcome = main(process.argv.slice(2));
    if (outcome.mode === 'mcp-stdio') {
      startMcpStdioServer();
    } else {
      process.stdout.write(outcome.text);
      process.exitCode = outcome.code;
    }
  } catch (cause) {
    if (cause instanceof UsageError) {
      process.stderr.write(`skillguard: ${safeFreeText(cause.message)}\n\n${USAGE}\n`);
      process.exitCode = 2;
    } else {
      process.stderr.write('skillguard: unexpected internal error\n');
      process.exitCode = 2;
    }
  }
}

function isSameFile(left, right) {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
}
