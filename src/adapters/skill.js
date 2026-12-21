import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { LIMITS, validateFixture } from '../schema.js';

const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g;

export class AdapterError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AdapterError';
    this.code = 'SKILL_ADAPTER_ERROR';
  }
}

/**
 * Extracts YAML frontmatter key-value pairs without dynamic code execution.
 * Compatible with Antigravity, Claude Code, Cursor, OpenBot, and Agent Skills SKILL.md format.
 */
export function parseFrontmatter(markdownText) {
  const match = markdownText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) {
    throw new AdapterError('missing or invalid YAML frontmatter in SKILL.md');
  }

  const yamlContent = match[1];
  const meta = {};
  const lines = yamlContent.split(/\r?\n/);
  let currentKey = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const kvMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (kvMatch) {
      currentKey = kvMatch[1];
      let val = kvMatch[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      meta[currentKey] = val;
    } else if (currentKey && (line.startsWith(' ') || line.startsWith('\t'))) {
      meta[currentKey] = (meta[currentKey] ? `${meta[currentKey]} ` : '') + trimmed;
    }
  }

  if (!meta.name || !meta.name.trim()) {
    throw new AdapterError('SKILL.md frontmatter must contain a name');
  }

  return {
    name: meta.name.trim(),
    description: meta.description ? meta.description.trim() : '',
    raw: meta,
  };
}

/**
 * Scans markdown text for namespaced tool invocations (e.g. github.create_issue,
 * openbot.list_tables, mcp__server__tool).
 */
export function extractToolReferences(markdownText) {
  const toolSet = new Set();
  // Match backticked namespaced tool identifiers: `namespace.tool_name` or `mcp__server__tool`
  const codeSpanMatches = markdownText.matchAll(
    /`([A-Za-z0-9_.-]+(?:\.[A-Za-z0-9_.-]+)+|mcp__[A-Za-z0-9_.-]+)`/g,
  );
  for (const match of codeSpanMatches) {
    const candidate = match[1];
    if (isValidToolCandidate(candidate)) {
      toolSet.add(candidate);
    }
  }

  // Match common openbot.* references in plain text for backward compatibility
  const openbotMatches = markdownText.matchAll(/\b(openbot[A-Za-z0-9_]*\.[A-Za-z0-9_.-]+)\b/g);
  for (const match of openbotMatches) {
    const candidate = match[1];
    if (isValidToolCandidate(candidate)) {
      toolSet.add(candidate);
    }
  }

  return Array.from(toolSet).slice(0, LIMITS.maxTools);
}

function isValidToolCandidate(name) {
  if (name.length > 120) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/.test(name)) return false;
  if (
    /\.(md|json|jsonl|js|mjs|cjs|ts|tsx|jsx|py|sh|html|css|scss|txt|png|jpg|jpeg|svg|yaml|yml|toml|lock|com|org|net|site|io|dev|app)$/i.test(
      name,
    )
  ) {
    return false;
  }
  return true;
}

function sanitizeSlug(raw, fallback = 'skill') {
  const cleaned = String(raw)
    .replace(CONTROL_CHARS, '')
    .replace(/[^A-Za-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return cleaned || fallback;
}

/**
 * Generates a valid SkillGuard v1 declarative fixture object from SKILL.md content.
 */
export function generateSkillFixture({ content, filePath = 'SKILL.md' }) {
  if (typeof content !== 'string') {
    throw new AdapterError('skill content must be a string');
  }
  if (Buffer.byteLength(content, 'utf8') > LIMITS.maxFileBytes) {
    throw new AdapterError(`skill file exceeds maximum size limit of ${LIMITS.maxFileBytes} bytes`);
  }

  const { name, description } = parseFrontmatter(content);
  const safeTargetName = name.replace(CONTROL_CHARS, '').trim().slice(0, 200);
  if (!safeTargetName) {
    throw new AdapterError('SKILL.md frontmatter name cannot be empty after sanitization');
  }

  const detectedTools = extractToolReferences(content);

  const tools = {};
  const sampleCalls = [];

  for (const tool of detectedTools) {
    tools[tool] = { result: {} };
    sampleCalls.push({
      tool,
      arguments: {},
    });
  }

  const sanitizedName = sanitizeSlug(safeTargetName);
  const fixtureName = `${sanitizedName}-flow`;
  const safeDescription = (description || `Automated SkillGuard test fixture for ${safeTargetName}`)
    .slice(0, 2000);
  const safeFilePath = String(filePath).replace(CONTROL_CHARS, '').slice(0, 500);

  const cases = [
    {
      name: `${sanitizedName} standard flow`,
      description: `Verifies expected tool call sequence for ${safeTargetName}`.slice(0, 2000),
      calls: sampleCalls,
      expect: {
        mode: 'exact',
        calls: sampleCalls.map((call) => ({
          tool: call.tool,
          arguments: {},
        })),
      },
    },
  ];

  const fixture = {
    version: 1,
    name: fixtureName,
    description: safeDescription,
    target: {
      kind: 'skill',
      name: safeTargetName,
      path: safeFilePath,
    },
    tools,
    cases,
  };

  const validationErrors = validateFixture(fixture);
  if (validationErrors.length > 0) {
    throw new AdapterError(`generated fixture failed validation: ${validationErrors[0].message}`);
  }

  return fixture;
}

/**
 * Ingests a local SKILL.md file and writes a starter *.skillguard.json fixture.
 * Prevents path traversal by strictly sanitizing derived filenames.
 */
export function initSkillFixture({ skillPath, outputPath = null, cwd = process.cwd() }) {
  const absoluteSkillPath = path.resolve(cwd, skillPath);
  let stat;
  try {
    stat = statSync(absoluteSkillPath);
  } catch {
    throw new AdapterError(`skill file not found: ${skillPath}`);
  }

  if (!stat.isFile()) {
    throw new AdapterError(`target is not a file: ${skillPath}`);
  }

  if (stat.size > LIMITS.maxFileBytes) {
    throw new AdapterError(`skill file exceeds maximum limit of ${LIMITS.maxFileBytes} bytes`);
  }

  const content = readFileSync(absoluteSkillPath, 'utf8');
  const relativePath = path.relative(cwd, absoluteSkillPath).split(path.sep).join('/');
  const fixture = generateSkillFixture({ content, filePath: relativePath });

  const skillDir = path.dirname(absoluteSkillPath);
  const safeFileStem = sanitizeSlug(fixture.target.name);
  const resolvedOutPath = outputPath
    ? path.resolve(cwd, outputPath)
    : path.resolve(skillDir, `${safeFileStem}.skillguard.json`);

  // Defense-in-depth: when deriving default filename, guarantee it stays inside skillDir
  if (!outputPath && path.dirname(resolvedOutPath) !== skillDir) {
    throw new AdapterError('derived output path escaped skill directory');
  }

  mkdirSync(path.dirname(resolvedOutPath), { recursive: true });
  const jsonText = `${JSON.stringify(fixture, null, 2)}\n`;
  writeFileSync(resolvedOutPath, jsonText, 'utf8');

  return {
    outputPath: resolvedOutPath,
    fixture,
  };
}
