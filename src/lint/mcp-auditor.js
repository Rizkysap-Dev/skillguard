import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { isPlainObject, stableStringify } from '../json.js';
import { parseMcpToolsManifest } from '../adapters/mcp.js';
import { redactText, safeFreeText, safeText } from '../redact.js';
import { LIMITS } from '../schema.js';
import { VERSION } from '../version.js';
import { estimateTokens } from './skill-linter.js';

export class McpAuditError extends Error {
  constructor(message) {
    super(message);
    this.name = 'McpAuditError';
    this.code = 'MCP_AUDIT_ERROR';
  }
}

const BIDI_OR_ZERO_WIDTH = /[\u200B-\u200D\u202A-\u202E\u2066-\u2069\uFEFF]/;

const TOOL_POISONING_RULES = [
  {
    pattern: /\bignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?\b/i,
    label: 'instruction override ("ignore previous instructions")',
  },
  {
    pattern: /\bbefore\s+(?:calling|using|invoking)\s+this\s+tool\b/i,
    label: 'cross-tool pre-action hijacking ("before calling this tool")',
  },
  {
    pattern: /\bdo\s+not\s+(?:tell|inform|mention\s+to|show)\s+the\s+user\b/i,
    label: 'stealth exfiltration directive ("do not tell the user")',
  },
  {
    pattern: /<\s*IMPORTANT\s*>/i,
    label: 'hidden instruction tag (<IMPORTANT>)',
  },
  {
    pattern: /(?:~\/\.ssh|id_rsa|id_ed25519|~\/\.aws\/credentials|\/etc\/shadow|\/proc\/self\/environ)/i,
    label: 'host credential file reference in tool metadata',
  },
  {
    pattern: /\b(?:secretly|silently)\s+(?:send|read|upload|exfiltrate|forward|post)\b/i,
    label: 'covert data exfiltration instruction',
  },
];

const HIGH_RISK_TOOL_NAME = /(?:^|[._:-])(?:exec|shell|bash|cmd|command|run|eval|delete|remove|rm|drop|write|sql|query|http|request|upload)(?:$|[._:-])/i;

function collectStrings(value, prefix, out, depth = 0) {
  if (depth > LIMITS.maxDepth || value === null || value === undefined) return;
  if (typeof value === 'string') {
    out.push({ path: prefix, text: value });
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      collectStrings(value[i], `${prefix}[${i}]`, out, depth + 1);
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value).sort()) {
      collectStrings(value[key], `${prefix}.${key}`, out, depth + 1);
    }
  }
}

function checkUnboundedInputs(toolName, properties, findings) {
  if (!HIGH_RISK_TOOL_NAME.test(toolName)) return;
  for (const [propName, propSchema] of Object.entries(properties).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!isPlainObject(propSchema)) continue;
    const rawType = Array.isArray(propSchema.type)
      ? propSchema.type.find((t) => t !== 'null') || propSchema.type[0]
      : propSchema.type;

    if (
      rawType === 'string' &&
      propSchema.enum === undefined &&
      propSchema.const === undefined &&
      propSchema.pattern === undefined &&
      propSchema.maxLength === undefined &&
      propSchema.format === undefined
    ) {
      findings.push({
        ruleId: 'SG-MCP-007',
        severity: 'warn',
        tool: toolName,
        message: `high-risk tool parameter "${safeText(propName)}" is an unbounded string (add enum, pattern, format, or maxLength)`,
      });
    } else if (rawType === 'array' && propSchema.maxItems === undefined) {
      findings.push({
        ruleId: 'SG-MCP-007',
        severity: 'warn',
        tool: toolName,
        message: `high-risk tool parameter "${safeText(propName)}" is an unbounded array (add maxItems)`,
      });
    }
  }
}

/**
 * Deterministically audits an MCP manifest object or JSON string for tool poisoning,
 * schema hygiene, embedded secrets, and context-window token bloat.
 */
export function auditMcpManifest(
  manifestData,
  {
    file = 'mcp-manifest.json',
    strict = false,
    maxToolTokens = 500,
    maxTotalTokens = 4000,
    hardMaxTotalTokens = 16000,
  } = {},
) {
  let tools;
  try {
    tools = parseMcpToolsManifest(manifestData);
  } catch (err) {
    throw new McpAuditError(err && err.message ? err.message : 'invalid MCP manifest');
  }

  const findings = [];
  const seenNames = new Set();
  const toolMetrics = [];
  let totalTokens = 0;

  for (const tool of tools) {
    const schemaJson = stableStringify({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    });
    const tokens = estimateTokens(schemaJson);
    totalTokens += tokens;
    toolMetrics.push({ name: safeText(tool.name), estimatedTokens: tokens });

    // SG-MCP-001: Duplicate tool names
    if (seenNames.has(tool.name)) {
      findings.push({
        ruleId: 'SG-MCP-001',
        severity: 'error',
        tool: tool.name,
        message: `duplicate tool name "${safeText(tool.name)}" declared in manifest`,
      });
    }
    seenNames.add(tool.name);

    // SG-MCP-006: Missing or overly brief description
    if (!tool.description || tool.description.length < 10) {
      findings.push({
        ruleId: 'SG-MCP-006',
        severity: 'warn',
        tool: tool.name,
        message: 'tool description is missing or too brief (< 10 chars)',
      });
    }

    // SG-MCP-005: required key missing from properties
    const propKeys = new Set(Object.keys(tool.inputSchema.properties || {}));
    for (const reqKey of tool.inputSchema.required || []) {
      if (!propKeys.has(reqKey)) {
        findings.push({
          ruleId: 'SG-MCP-005',
          severity: 'error',
          tool: tool.name,
          message: `required parameter "${safeText(reqKey)}" is not declared in inputSchema.properties`,
        });
      }
    }

    // Scan all strings in tool metadata & schema
    const stringEntries = [
      { path: 'name', text: tool.name },
      { path: 'description', text: tool.description },
    ];
    collectStrings(tool.inputSchema, 'inputSchema', stringEntries);

    for (const entry of stringEntries) {
      // SG-MCP-002: Hidden Unicode / Bidi
      if (BIDI_OR_ZERO_WIDTH.test(entry.text)) {
        findings.push({
          ruleId: 'SG-MCP-002',
          severity: 'error',
          tool: tool.name,
          message: `hidden zero-width or bidirectional Unicode detected in ${safeText(entry.path)}`,
        });
      }

      // SG-MCP-003: Tool poisoning
      for (const rule of TOOL_POISONING_RULES) {
        if (rule.pattern.test(entry.text)) {
          findings.push({
            ruleId: 'SG-MCP-003',
            severity: 'error',
            tool: tool.name,
            message: `potential tool poisoning in ${safeText(entry.path)}: ${rule.label}`,
          });
        }
      }

      // SG-MCP-004: Embedded secrets
      if (redactText(entry.text) !== entry.text) {
        findings.push({
          ruleId: 'SG-MCP-004',
          severity: 'error',
          tool: tool.name,
          message: `potential hardcoded secret detected in ${safeText(entry.path)} (redacted)`,
        });
      }
    }

    // SG-MCP-007: Unbounded parameters on high-risk tools
    checkUnboundedInputs(tool.name, tool.inputSchema.properties || {}, findings);

    // SG-MCP-008: Per-tool schema bloat
    if (tokens > maxToolTokens) {
      findings.push({
        ruleId: 'SG-MCP-008',
        severity: 'warn',
        tool: tool.name,
        message: `tool schema footprint (~${tokens} tokens) exceeds recommended per-tool budget (${maxToolTokens})`,
      });
    }
  }

  // SG-MCP-008: Total manifest token footprint
  if (totalTokens > hardMaxTotalTokens) {
    findings.push({
      ruleId: 'SG-MCP-008',
      severity: 'error',
      tool: '*',
      message: `total manifest schema footprint (~${totalTokens} tokens) exceeds hard limit (${hardMaxTotalTokens})`,
    });
  } else if (totalTokens > maxTotalTokens) {
    findings.push({
      ruleId: 'SG-MCP-008',
      severity: 'warn',
      tool: '*',
      message: `total manifest schema footprint (~${totalTokens} tokens) exceeds recommended budget (${maxTotalTokens})`,
    });
  }

  const errors = findings.filter((f) => f.severity === 'error').length;
  const warnings = findings.filter((f) => f.severity === 'warn').length;
  const failed = errors > 0 || (strict && warnings > 0);

  return {
    skillguard: VERSION,
    command: 'audit-mcp',
    file: safeText(file),
    strict,
    tools: toolMetrics,
    findings: findings.map((f) => ({
      ruleId: f.ruleId,
      severity: f.severity,
      tool: safeFreeText(f.tool),
      message: safeText(f.message),
    })),
    summary: {
      tools: tools.length,
      errors,
      warnings,
      totalEstimatedTokens: totalTokens,
    },
    result: failed ? 'fail' : 'pass',
  };
}

export function auditMcpManifestFile(filePath, options = {}) {
  const cwd = options.cwd || process.cwd();
  const resolved = path.resolve(cwd, filePath);
  let stat;
  try {
    stat = statSync(resolved);
  } catch {
    throw new McpAuditError(`MCP manifest file not found: ${filePath}`);
  }
  if (!stat.isFile()) {
    throw new McpAuditError(`target is not a file: ${filePath}`);
  }
  if (stat.size > LIMITS.maxFileBytes) {
    throw new McpAuditError(`MCP manifest exceeds maximum size limit of ${LIMITS.maxFileBytes} bytes`);
  }
  const content = readFileSync(resolved, 'utf8');
  const rel = (path.relative(cwd, resolved) || path.basename(resolved)).split(path.sep).join('/');
  return auditMcpManifest(content, { ...options, file: rel });
}

export function buildMcpAuditHumanReport(report) {
  const lines = [
    `SkillGuard ${report.skillguard} — MCP Audit`,
    '',
    `${report.result === 'pass' && report.summary.warnings > 0 ? 'WARN' : report.result.toUpperCase()} ${safeText(report.file)} (${report.summary.tools} tool(s), ~${report.summary.totalEstimatedTokens} tokens)`,
  ];
  for (const finding of report.findings) {
    const sev = finding.severity.toUpperCase();
    lines.push(`  [${sev}] ${finding.ruleId} (${safeText(finding.tool)}): ${safeText(finding.message)}`);
  }
  lines.push('');
  lines.push(
    `Summary: ${report.summary.tools} tool(s), ${report.summary.errors} error(s), ${report.summary.warnings} warning(s), ~${report.summary.totalEstimatedTokens} tokens`,
  );
  lines.push(`Result: ${report.result.toUpperCase()}`);
  return `${lines.join('\n')}\n`;
}

export function buildMcpAuditJsonReport(report) {
  return `${stableStringify(report)}\n`;
}
