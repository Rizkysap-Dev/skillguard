import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { isPlainObject } from './json.js';
import { LIMITS } from './schema.js';

const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/;

export class TraceLoadError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TraceLoadError';
    this.code = 'TRACE_LOAD_ERROR';
  }
}

function assertSafeValue(value, label, depth = 0) {
  if (depth > LIMITS.maxDepth) {
    throw new TraceLoadError(`${label} exceeds maximum depth of ${LIMITS.maxDepth}`);
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TraceLoadError(`${label} contains non-finite number`);
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > LIMITS.maxArray) {
      throw new TraceLoadError(`${label} exceeds maximum array length of ${LIMITS.maxArray}`);
    }
    for (let i = 0; i < value.length; i += 1) {
      assertSafeValue(value[i], `${label}[${i}]`, depth + 1);
    }
    return;
  }
  if (isPlainObject(value)) {
    const keys = Object.getOwnPropertyNames(value);
    if (keys.length > LIMITS.maxObjectKeys) {
      throw new TraceLoadError(`${label} exceeds maximum object keys of ${LIMITS.maxObjectKeys}`);
    }
    for (const key of keys) {
      if (DANGEROUS_KEYS.has(key)) {
        throw new TraceLoadError(`forbidden key "${key}" in ${label}`);
      }
      assertSafeValue(value[key], `${label}.${key}`, depth + 1);
    }
    return;
  }
  throw new TraceLoadError(`${label} contains non-JSON value`);
}

function normalizeTraceCall(entry, index) {
  const label = `trace[${index}]`;
  if (!isPlainObject(entry)) {
    throw new TraceLoadError(`${label} must be an object`);
  }
  assertSafeValue(entry, label, 0);
  if (typeof entry.tool !== 'string' || !TOOL_NAME.test(entry.tool)) {
    throw new TraceLoadError(`${label}.tool must be a valid tool identifier`);
  }
  if (entry.arguments !== undefined && !isPlainObject(entry.arguments)) {
    throw new TraceLoadError(`${label}.arguments must be a plain object`);
  }
  const normalized = {
    tool: entry.tool,
    arguments: entry.arguments === undefined ? {} : entry.arguments,
  };
  if (entry.result !== undefined) normalized.result = entry.result;
  if (entry.error !== undefined) {
    if (!isPlainObject(entry.error)) {
      throw new TraceLoadError(`${label}.error must be an object`);
    }
    normalized.error = entry.error;
  }
  return normalized;
}

function normalizeCallList(list, label) {
  if (!Array.isArray(list)) {
    throw new TraceLoadError(`${label} must be an array of tool calls`);
  }
  if (list.length > LIMITS.maxCalls) {
    throw new TraceLoadError(`${label} exceeds maximum of ${LIMITS.maxCalls} calls`);
  }
  return list.map((entry, idx) => normalizeTraceCall(entry, idx));
}

/**
 * Parses a recorded agent tool-call trace from JSON or JSONL text.
 * Supports:
 *  - JSON array of calls: [{ tool, arguments, result?, error? }, ...]
 *  - JSON object: { calls: [...] } or { cases: { "<caseName>": [...] } }
 *  - JSONL: one call object per non-empty line (optionally grouped by `case` field)
 */
export function parseTraceText(text) {
  if (typeof text !== 'string') {
    throw new TraceLoadError('trace content must be a string');
  }
  if (Buffer.byteLength(text, 'utf8') > LIMITS.maxFileBytes) {
    throw new TraceLoadError(`trace exceeds maximum size limit of ${LIMITS.maxFileBytes} bytes`);
  }
  const trimmed = text.trim();
  if (!trimmed) {
    return {
      mode: 'flat',
      calls: [],
      resolveForCase: () => [],
    };
  }

  // Try parsing as a single JSON document first
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const calls = normalizeCallList(parsed, 'trace');
        return { mode: 'flat', calls, resolveForCase: () => calls };
      }
      if (isPlainObject(parsed)) {
        assertSafeValue(parsed, 'trace', 0);
        if (Object.hasOwn(parsed, 'cases')) {
          if (!isPlainObject(parsed.cases)) {
            throw new TraceLoadError('trace.cases must be an object mapping case names to call arrays');
          }
          const byCase = new Map();
          for (const [caseName, caseCalls] of Object.entries(parsed.cases)) {
            byCase.set(caseName, normalizeCallList(caseCalls, `trace.cases.${caseName}`));
          }
          return {
            mode: 'by-case',
            cases: byCase,
            resolveForCase: (caseName) => (byCase.has(caseName) ? byCase.get(caseName) : []),
          };
        }
        if (Object.hasOwn(parsed, 'calls')) {
          const calls = normalizeCallList(parsed.calls, 'trace.calls');
          return { mode: 'flat', calls, resolveForCase: () => calls };
        }
        // Single call JSON object
        if (Object.hasOwn(parsed, 'tool')) {
          const calls = [normalizeTraceCall(parsed, 0)];
          return { mode: 'flat', calls, resolveForCase: () => calls };
        }
        throw new TraceLoadError('trace JSON object must contain "calls", "cases", or "tool"');
      }
    } catch (err) {
      if (err instanceof TraceLoadError) throw err;
      // Fall through to JSONL parsing (e.g. multiple JSON objects separated by newlines)
    }
  }

  // Parse as JSONL (newline-delimited JSON objects)
  const lines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length > LIMITS.maxCalls * LIMITS.maxCases) {
    throw new TraceLoadError('trace JSONL exceeds maximum allowed entries');
  }

  const parsedLines = lines.map((line, idx) => {
    try {
      return JSON.parse(line);
    } catch {
      throw new TraceLoadError(`invalid JSON on trace line ${idx + 1}`);
    }
  });

  const hasCaseTags = parsedLines.some((item) => isPlainObject(item) && typeof item.case === 'string');
  if (hasCaseTags) {
    const byCase = new Map();
    for (let idx = 0; idx < parsedLines.length; idx += 1) {
      const item = parsedLines[idx];
      if (!isPlainObject(item) || typeof item.case !== 'string' || !item.case.trim()) {
        throw new TraceLoadError(`trace line ${idx + 1} missing "case" string`);
      }
      const key = item.case;
      if (!byCase.has(key)) byCase.set(key, []);
      const bucket = byCase.get(key);
      if (bucket.length >= LIMITS.maxCalls) {
        throw new TraceLoadError(`trace case "${key}" exceeds maximum of ${LIMITS.maxCalls} calls`);
      }
      bucket.push(normalizeTraceCall(item, idx));
    }
    return {
      mode: 'by-case',
      cases: byCase,
      resolveForCase: (caseName) => (byCase.has(caseName) ? byCase.get(caseName) : []),
    };
  }

  const calls = normalizeCallList(parsedLines, 'trace');
  return { mode: 'flat', calls, resolveForCase: () => calls };
}

export function loadTraceFile(filePath, cwd = process.cwd()) {
  const resolved = path.resolve(cwd, filePath);
  let stat;
  try {
    stat = statSync(resolved);
  } catch {
    throw new TraceLoadError(`trace file not found: ${filePath}`);
  }
  if (!stat.isFile()) {
    throw new TraceLoadError(`trace target is not a file: ${filePath}`);
  }
  if (stat.size > LIMITS.maxFileBytes) {
    throw new TraceLoadError(`trace file exceeds maximum size limit of ${LIMITS.maxFileBytes} bytes`);
  }
  const text = readFileSync(resolved, 'utf8');
  return parseTraceText(text);
}
