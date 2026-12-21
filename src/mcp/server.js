import path from 'node:path';
import { generateMcpManifestFixture, initMcpFixture } from '../adapters/mcp.js';
import { generateSkillFixture, initSkillFixture } from '../adapters/skill.js';
import { fuzzFixtureSource, fuzzTargetFile } from '../fuzzer/runner.js';
import { isPlainObject, stableStringify } from '../json.js';
import { auditMcpManifest, auditMcpManifestFile } from '../lint/mcp-auditor.js';
import { lintSkillContent, lintSkillPath } from '../lint/skill-linter.js';
import { loadFixtureFile } from '../loader.js';
import { safeFreeText } from '../redact.js';
import { buildJsonReport } from '../report.js';
import { runFixtureSource, ValidationError } from '../runner.js';
import { loadTraceFile } from '../trace.js';
import { VERSION } from '../version.js';

const PROTOCOL_VERSION = '2024-11-05';

export const MCP_TOOLS = Object.freeze([
  {
    name: 'skillguard_test',
    description:
      'Run deterministic zero-LLM SkillGuard fixture assertions from a file path or inline fixture JSON.',
    inputSchema: {
      type: 'object',
      properties: {
        fixturePath: {
          type: 'string',
          maxLength: 500,
          description: 'Relative or absolute path to a *.skillguard.json fixture file.',
        },
        fixture: {
          type: 'object',
          description: 'Inline SkillGuard v1 fixture object to validate and execute.',
        },
        tracePath: {
          type: 'string',
          maxLength: 500,
          description: 'Optional path to a JSON or JSONL recorded agent trace to replay.',
        },
      },
    },
  },
  {
    name: 'skillguard_lint_skill',
    description:
      'Audit a SKILL.md file, directory, or inline markdown for frontmatter, prompt injection, secrets, and token budget.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          maxLength: 500,
          description: 'Path to a SKILL.md file or directory containing skills.',
        },
        content: {
          type: 'string',
          maxLength: 262144,
          description: 'Inline SKILL.md markdown content to audit without reading disk.',
        },
        strict: {
          type: 'boolean',
          description: 'Treat warnings as failures when true.',
        },
        maxTokens: {
          type: 'integer',
          minimum: 100,
          maximum: 16000,
          description: 'Recommended token budget threshold before warning.',
        },
      },
    },
  },
  {
    name: 'skillguard_audit_mcp',
    description:
      'Audit an MCP tools/list manifest file or inline JSON for tool poisoning, schema hygiene, and context bloat.',
    inputSchema: {
      type: 'object',
      properties: {
        manifestPath: {
          type: 'string',
          maxLength: 500,
          description: 'Path to a local MCP manifest JSON file.',
        },
        manifest: {
          type: 'object',
          description: 'Inline MCP manifest object containing a tools array.',
        },
        strict: {
          type: 'boolean',
          description: 'Treat warnings as failures when true.',
        },
        maxTokens: {
          type: 'integer',
          minimum: 100,
          maximum: 16000,
          description: 'Recommended total schema token budget threshold.',
        },
      },
    },
  },
  {
    name: 'skillguard_init',
    description:
      'Generate a deterministic SkillGuard v1 fixture from a SKILL.md file or MCP tools manifest.',
    inputSchema: {
      type: 'object',
      properties: {
        sourceKind: {
          type: 'string',
          enum: ['skill', 'mcp'],
          description: 'Type of source artifact to ingest.',
        },
        sourcePath: {
          type: 'string',
          maxLength: 500,
          description: 'Path to the source SKILL.md or MCP manifest JSON file.',
        },
        content: {
          type: 'string',
          maxLength: 262144,
          description: 'Inline SKILL.md or MCP manifest JSON string when not reading from disk.',
        },
        outputPath: {
          type: 'string',
          maxLength: 500,
          description: 'Optional output path when write is true.',
        },
        write: {
          type: 'boolean',
          description: 'Write the generated fixture to disk when true (default false returns JSON only).',
        },
      },
      required: ['sourceKind'],
    },
  },
  {
    name: 'skillguard_fuzz',
    description:
      'Run deterministic boundary and runtime-safety fuzzing against a SkillGuard fixture or MCP manifest.',
    inputSchema: {
      type: 'object',
      properties: {
        targetPath: {
          type: 'string',
          maxLength: 500,
          description: 'Path to a *.skillguard.json fixture or MCP manifest JSON file.',
        },
        fixture: {
          type: 'object',
          description: 'Inline SkillGuard v1 fixture object to fuzz in memory.',
        },
        maxCases: {
          type: 'integer',
          minimum: 1,
          maximum: 1000,
          description: 'Maximum deterministic mutations to execute (default 200).',
        },
      },
    },
  },
]);

function okToolResult(payload, isError = false) {
  return {
    content: [{ type: 'text', text: stableStringify(payload) }],
    isError,
  };
}

function callTool(name, args, { cwd = process.cwd() } = {}) {
  const input = isPlainObject(args) ? args : {};

  if (name === 'skillguard_test') {
    const trace = input.tracePath ? loadTraceFile(input.tracePath, cwd) : null;
    let source;
    let label = 'inline.skillguard.json';
    if (typeof input.fixturePath === 'string' && input.fixturePath.trim()) {
      const resolved = path.resolve(cwd, input.fixturePath);
      source = loadFixtureFile(resolved);
      label = (path.relative(cwd, resolved) || path.basename(resolved)).split(path.sep).join('/');
    } else if (isPlainObject(input.fixture)) {
      source = input.fixture;
    } else {
      return okToolResult({ error: 'provide either fixturePath or fixture object' }, true);
    }

    try {
      const res = runFixtureSource(source, { trace });
      const entry = {
        file: label,
        name: res.name,
        cases: res.cases,
        status: res.cases.some((c) => c.status === 'fail') ? 'fail' : 'pass',
      };
      const report = buildJsonReport([entry]);
      return okToolResult(report, report.result !== 'pass');
    } catch (err) {
      if (err instanceof ValidationError) {
        const report = buildJsonReport([{ file: label, status: 'invalid', errors: err.errors }]);
        return okToolResult(report, true);
      }
      throw err;
    }
  }

  if (name === 'skillguard_lint_skill') {
    const strict = Boolean(input.strict);
    const maxTokens = typeof input.maxTokens === 'number' ? input.maxTokens : 4000;
    if (typeof input.path === 'string' && input.path.trim()) {
      const report = lintSkillPath(input.path, { cwd, strict, maxTokens });
      return okToolResult(report, report.result !== 'pass');
    }
    if (typeof input.content === 'string') {
      const res = lintSkillContent(input.content, { file: 'SKILL.md', maxTokens });
      const failed = res.errors > 0 || (strict && res.warnings > 0);
      const report = {
        skillguard: VERSION,
        command: 'lint',
        strict,
        skills: [res],
        summary: {
          files: 1,
          errors: res.errors,
          warnings: res.warnings,
          totalEstimatedTokens: res.estimatedTokens,
        },
        result: failed ? 'fail' : 'pass',
      };
      return okToolResult(report, failed);
    }
    return okToolResult({ error: 'provide either path or content' }, true);
  }

  if (name === 'skillguard_audit_mcp') {
    const strict = Boolean(input.strict);
    const maxTotalTokens = typeof input.maxTokens === 'number' ? input.maxTokens : 4000;
    if (typeof input.manifestPath === 'string' && input.manifestPath.trim()) {
      const report = auditMcpManifestFile(input.manifestPath, { cwd, strict, maxTotalTokens });
      return okToolResult(report, report.result !== 'pass');
    }
    if (isPlainObject(input.manifest)) {
      const report = auditMcpManifest(input.manifest, {
        file: 'inline-mcp-manifest.json',
        strict,
        maxTotalTokens,
      });
      return okToolResult(report, report.result !== 'pass');
    }
    return okToolResult({ error: 'provide either manifestPath or manifest object' }, true);
  }

  if (name === 'skillguard_init') {
    const kind = input.sourceKind;
    if (kind !== 'skill' && kind !== 'mcp') {
      return okToolResult({ error: 'sourceKind must be "skill" or "mcp"' }, true);
    }
    const shouldWrite = Boolean(input.write);
    if (typeof input.sourcePath === 'string' && input.sourcePath.trim()) {
      if (shouldWrite) {
        const res =
          kind === 'mcp'
            ? initMcpFixture({ manifestPath: input.sourcePath, outputPath: input.outputPath || null, cwd })
            : initSkillFixture({ skillPath: input.sourcePath, outputPath: input.outputPath || null, cwd });
        return okToolResult({
          outputPath: path.relative(cwd, res.outputPath).split(path.sep).join('/'),
          fixture: res.fixture,
        });
      }
      // Read-only in-memory generation
      const resolved = path.resolve(cwd, input.sourcePath);
      const rel = path.relative(cwd, resolved).split(path.sep).join('/');
      const raw = loadRawText(resolved);
      const fixture =
        kind === 'mcp'
          ? generateMcpManifestFixture(raw, { filePath: rel })
          : generateSkillFixture({ content: raw, filePath: rel });
      return okToolResult({ fixture });
    }
    if (typeof input.content === 'string') {
      const fixture =
        kind === 'mcp'
          ? generateMcpManifestFixture(input.content)
          : generateSkillFixture({ content: input.content });
      return okToolResult({ fixture });
    }
    return okToolResult({ error: 'provide either sourcePath or content' }, true);
  }

  if (name === 'skillguard_fuzz') {
    const maxCases = typeof input.maxCases === 'number' ? Math.min(Math.max(1, input.maxCases), 1000) : 200;
    if (typeof input.targetPath === 'string' && input.targetPath.trim()) {
      const report = fuzzTargetFile(input.targetPath, { cwd, maxCases });
      return okToolResult(report, report.result !== 'pass');
    }
    if (isPlainObject(input.fixture)) {
      const report = fuzzFixtureSource(input.fixture, { file: 'inline.skillguard.json', maxCases });
      return okToolResult(report, report.result !== 'pass');
    }
    return okToolResult({ error: 'provide either targetPath or fixture object' }, true);
  }

  return null;
}

import { readFileSync, statSync } from 'node:fs';
import { LIMITS } from '../schema.js';

function loadRawText(resolved) {
  const stat = statSync(resolved);
  if (!stat.isFile()) throw new Error('target is not a file');
  if (stat.size > LIMITS.maxFileBytes) {
    throw new Error(`file exceeds maximum size limit of ${LIMITS.maxFileBytes} bytes`);
  }
  return readFileSync(resolved, 'utf8');
}

/**
 * Pure deterministic JSON-RPC 2.0 handler for MCP requests.
 * Returns a JSON-RPC response object, or null for notifications.
 */
export function handleMcpMessage(msg, { cwd = process.cwd() } = {}) {
  if (!isPlainObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return {
      jsonrpc: '2.0',
      id: isPlainObject(msg) && msg.id !== undefined ? msg.id : null,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }

  const isNotification = msg.id === undefined;

  if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') {
    return null;
  }

  if (msg.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: 'skillguard',
          version: VERSION,
        },
      },
    };
  }

  if (msg.method === 'ping') {
    return { jsonrpc: '2.0', id: msg.id, result: {} };
  }

  if (msg.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools: MCP_TOOLS },
    };
  }

  if (msg.method === 'tools/call') {
    const params = isPlainObject(msg.params) ? msg.params : {};
    const toolName = params.name;
    if (typeof toolName !== 'string') {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32602, message: 'Missing tool name' },
      };
    }
    try {
      const toolResult = callTool(toolName, params.arguments, { cwd });
      if (toolResult === null) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Unknown tool: ${safeFreeText(toolName)}` },
        };
      }
      return { jsonrpc: '2.0', id: msg.id, result: toolResult };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: okToolResult(
          { error: safeFreeText(err && err.message ? err.message : 'tool execution failed') },
          true,
        ),
      };
    }
  }

  if (isNotification) return null;
  return {
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: `Method not found: ${safeFreeText(msg.method)}` },
  };
}

/**
 * Starts the zero-dependency MCP stdio server supporting both newline-delimited
 * JSON-RPC messages (MCP stdio standard) and Content-Length framed messages.
 */
export function startMcpStdioServer({ input = process.stdin, output = process.stdout, cwd = process.cwd() } = {}) {
  let buffer = '';

  function emit(response) {
    if (response === null) return;
    output.write(`${JSON.stringify(response)}\n`);
  }

  function processPayload(rawJson) {
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      emit({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }
    emit(handleMcpMessage(parsed, { cwd }));
  }

  function drain() {
    while (buffer.length > 0) {
      if (buffer.startsWith('Content-Length:')) {
        const sepIdx = buffer.indexOf('\r\n\r\n');
        if (sepIdx === -1) return;
        const header = buffer.slice(0, sepIdx);
        const match = header.match(/Content-Length:\s*(\d+)/i);
        if (!match) {
          buffer = '';
          return;
        }
        const byteLen = Number.parseInt(match[1], 10);
        const bodyStart = sepIdx + 4;
        const bodySlice = buffer.slice(bodyStart);
        if (Buffer.byteLength(bodySlice, 'utf8') < byteLen) return;
        const bodyBuf = Buffer.from(bodySlice, 'utf8');
        const payload = bodyBuf.subarray(0, byteLen).toString('utf8');
        buffer = bodyBuf.subarray(byteLen).toString('utf8');
        processPayload(payload);
        continue;
      }

      const nlIdx = buffer.indexOf('\n');
      if (nlIdx === -1) return;
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      if (line.length > 0) {
        processPayload(line);
      }
    }
  }

  input.setEncoding('utf8');
  input.on('data', (chunk) => {
    buffer += chunk;
    drain();
  });
  input.on('end', () => {
    if (buffer.trim().length > 0 && !buffer.startsWith('Content-Length:')) {
      processPayload(buffer.trim());
      buffer = '';
    }
  });
}
