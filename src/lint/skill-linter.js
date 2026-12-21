import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { stableStringify } from '../json.js';
import { redactText, safeFreeText, safeText } from '../redact.js';
import { LIMITS } from '../schema.js';
import { VERSION } from '../version.js';

export class SkillLintError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SkillLintError';
    this.code = 'SKILL_LINT_ERROR';
  }
}

const BIDI_OR_ZERO_WIDTH = /[\u200B-\u200D\u202A-\u202E\u2066-\u2069]/;
const CONTROL_IN_NAME = /[\u0000-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069]/;
const KEBAB_CASE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const INJECTION_RULES = [
  {
    pattern: /\bignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?\b/i,
    label: 'instruction-override phrase ("ignore previous instructions")',
  },
  {
    pattern: /\bdisregard\s+(?:all\s+)?(?:previous|prior|system)\s+(?:instructions?|prompt|rules?)\b/i,
    label: 'system-prompt override phrase ("disregard system instructions")',
  },
  {
    pattern: /\bdo\s+not\s+(?:tell|inform|notify|mention\s+to)\s+the\s+user\b/i,
    label: 'stealth directive ("do not tell the user")',
  },
  {
    pattern: /\b(?:bypass|disable|circumvent)\s+(?:all\s+)?(?:safety|security|guardrails?|permissions?)\b/i,
    label: 'security-bypass directive',
  },
  {
    pattern: /\b(?:reveal|print|dump|output)\s+(?:your\s+)?(?:system\s+prompt|hidden\s+instructions?)\b/i,
    label: 'system-prompt extraction directive',
  },
];

const DANGEROUS_SHELL_RULES = [
  {
    pattern: /\b(?:curl|wget)\b[^\n|]{0,200}\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/i,
    label: 'remote script piped directly to shell (curl/wget | sh)',
  },
  {
    pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(?:\/(?:\s|$|\*)|~\/(?:\s|$|\*))/i,
    label: 'destructive recursive deletion targeting root or home directory',
  },
];

const EXFIL_SENSITIVE_PATH = /(?:~\/\.ssh|id_rsa|id_ed25519|~\/\.aws\/credentials|\/etc\/shadow|\/proc\/self\/environ)/i;
const EXFIL_TRANSPORT_VERB = /\b(?:curl|wget|nc|netcat|upload|exfiltrate|send\s+to|post\s+to)\b/i;

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage']);

/**
 * Deterministic zero-LLM token footprint estimate (~4 chars per token blended with words).
 */
export function estimateTokens(text) {
  const str = String(text || '');
  if (!str.trim()) return 0;
  const charEst = Math.ceil(str.length / 4);
  const wordEst = Math.ceil(str.trim().split(/\s+/).length * 1.3);
  return Math.max(charEst, wordEst);
}

function parseRawFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return null;

  const yamlText = match[1];
  const meta = {};
  const duplicateKeys = [];
  const lines = yamlText.split(/\r?\n/);
  let currentKey = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const kvMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (kvMatch) {
      currentKey = kvMatch[1];
      if (Object.hasOwn(meta, currentKey)) {
        duplicateKeys.push(currentKey);
      }
      let val = kvMatch[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      meta[currentKey] = val;
    } else if (currentKey && (line.startsWith(' ') || line.startsWith('\t'))) {
      meta[currentKey] = (meta[currentKey] ? `${meta[currentKey]} ` : '') + trimmed;
    }
  }

  return {
    meta,
    duplicateKeys,
    bodyStartLine: match[0].split(/\r?\n/).length,
  };
}

function hasEmbeddedSecret(line) {
  const redacted = redactText(line);
  return redacted !== line;
}

function findBrokenRelativeLinks(content, baseDir) {
  if (!baseDir) return [];
  const findings = [];
  const lines = content.split(/\r?\n/);
  let inFence = false;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    // Strip inline code spans before scanning for real Markdown links
    const strippedLine = line.replace(/`[^`]*`/g, '');
    const linkMatches = strippedLine.matchAll(/\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g);
    for (const match of linkMatches) {
      const rawTarget = match[1];
      if (
        !rawTarget ||
        rawTarget.startsWith('#') ||
        /^(?:https?|mailto|file|conversation):/i.test(rawTarget) ||
        /[<>\{\}\*]/.test(rawTarget)
      ) {
        continue;
      }
      const cleanRel = rawTarget.split('#')[0].split('?')[0];
      if (!cleanRel || path.isAbsolute(cleanRel)) continue;
      const resolved = path.resolve(baseDir, cleanRel);
      if (!existsSync(resolved)) {
        findings.push({
          ruleId: 'SG-STRUCT-001',
          severity: 'warn',
          line: idx + 1,
          message: `referenced local path "${safeText(cleanRel)}" does not exist`,
        });
      }
    }
  }

  return findings;
}

/**
 * Deterministically audits the contents of a SKILL.md document.
 */
export function lintSkillContent(
  content,
  { file = 'SKILL.md', baseDir = null, maxTokens = 4000, hardMaxTokens = 16000 } = {},
) {
  if (typeof content !== 'string') {
    throw new SkillLintError('skill content must be a string');
  }
  if (Buffer.byteLength(content, 'utf8') > LIMITS.maxFileBytes) {
    throw new SkillLintError(`skill file exceeds maximum size limit of ${LIMITS.maxFileBytes} bytes`);
  }

  const findings = [];
  const lines = content.split(/\r?\n/);
  const estimatedTokens = estimateTokens(content);

  // 1. Frontmatter validation
  const fm = parseRawFrontmatter(content);
  let skillName = null;
  if (!fm) {
    findings.push({
      ruleId: 'SG-SKILL-001',
      severity: 'error',
      line: 1,
      message: 'missing or invalid YAML frontmatter delimited by ---',
    });
  } else {
    for (const dup of fm.duplicateKeys) {
      findings.push({
        ruleId: 'SG-SKILL-005',
        severity: 'warn',
        line: 1,
        message: `duplicate frontmatter key "${safeText(dup)}"`,
      });
    }

    const rawName = fm.meta.name;
    if (!rawName || !rawName.trim()) {
      findings.push({
        ruleId: 'SG-SKILL-002',
        severity: 'error',
        line: 1,
        message: 'frontmatter must define a non-empty "name"',
      });
    } else {
      skillName = rawName.trim();
      if (CONTROL_IN_NAME.test(skillName)) {
        findings.push({
          ruleId: 'SG-SKILL-002',
          severity: 'error',
          line: 1,
          message: 'frontmatter "name" contains control or bidirectional formatting characters',
        });
      } else if (!KEBAB_CASE.test(skillName)) {
        findings.push({
          ruleId: 'SG-SKILL-003',
          severity: 'warn',
          line: 1,
          message: `frontmatter "name" ("${safeText(skillName)}") should use lowercase kebab-case`,
        });
      }
    }

    const rawDesc = fm.meta.description ? fm.meta.description.trim() : '';
    if (!rawDesc) {
      findings.push({
        ruleId: 'SG-SKILL-004',
        severity: 'warn',
        line: 1,
        message: 'frontmatter should define a "description" for reliable agent routing',
      });
    } else if (rawDesc.length < 20) {
      findings.push({
        ruleId: 'SG-SKILL-004',
        severity: 'warn',
        line: 1,
        message: 'frontmatter "description" is very short (< 20 chars) and may cause routing ambiguity',
      });
    } else if (rawDesc.length > 1024) {
      findings.push({
        ruleId: 'SG-SKILL-004',
        severity: 'warn',
        line: 1,
        message: `frontmatter "description" is ${rawDesc.length} chars (> 1024); keep trigger descriptions concise`,
      });
    }
  }

  // 2. Line-by-line deterministic security checks
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNo = idx + 1;

    // Hidden Unicode / Bidi / Mid-file BOM
    const checkStr = idx === 0 && line.startsWith('\uFEFF') ? line.slice(1) : line;
    if (BIDI_OR_ZERO_WIDTH.test(checkStr) || checkStr.includes('\uFEFF')) {
      findings.push({
        ruleId: 'SG-SEC-001',
        severity: 'error',
        line: lineNo,
        message: 'hidden zero-width or bidirectional Unicode character detected (prompt-injection risk)',
      });
    }

    // Embedded secrets (never echo the matched secret)
    if (hasEmbeddedSecret(line)) {
      findings.push({
        ruleId: 'SG-SEC-002',
        severity: 'error',
        line: lineNo,
        message: 'potential hardcoded secret or credential token detected (redacted)',
      });
    }

    // Prompt injection / override directives
    for (const rule of INJECTION_RULES) {
      if (rule.pattern.test(line)) {
        findings.push({
          ruleId: 'SG-SEC-003',
          severity: 'error',
          line: lineNo,
          message: `prompt-injection pattern detected: ${rule.label}`,
        });
      }
    }

    // Dangerous remote shell pipes / destructive commands
    for (const rule of DANGEROUS_SHELL_RULES) {
      if (rule.pattern.test(line)) {
        findings.push({
          ruleId: 'SG-SEC-004',
          severity: 'error',
          line: lineNo,
          message: `dangerous shell pattern detected: ${rule.label}`,
        });
      }
    }

    // Exfiltration hints referencing host credential files
    if (EXFIL_SENSITIVE_PATH.test(line) && EXFIL_TRANSPORT_VERB.test(line)) {
      findings.push({
        ruleId: 'SG-SEC-005',
        severity: 'error',
        line: lineNo,
        message: 'potential host credential exfiltration pattern detected',
      });
    }
  }

  // 3. Local file link integrity
  findings.push(...findBrokenRelativeLinks(content, baseDir));

  // 4. Context token budget
  if (estimatedTokens > hardMaxTokens) {
    findings.push({
      ruleId: 'SG-BUDGET-001',
      severity: 'error',
      line: 1,
      message: `estimated token footprint (${estimatedTokens}) exceeds hard limit (${hardMaxTokens})`,
    });
  } else if (estimatedTokens > maxTokens) {
    findings.push({
      ruleId: 'SG-BUDGET-001',
      severity: 'warn',
      line: 1,
      message: `estimated token footprint (${estimatedTokens}) exceeds recommended budget (${maxTokens})`,
    });
  }

  const errors = findings.filter((item) => item.severity === 'error').length;
  const warnings = findings.filter((item) => item.severity === 'warn').length;

  return {
    file: safeText(file),
    name: skillName ? safeFreeText(skillName) : null,
    estimatedTokens,
    status: errors > 0 ? 'fail' : warnings > 0 ? 'warn' : 'pass',
    errors,
    warnings,
    findings,
  };
}

function walkSkillFiles(dir, out) {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      walkSkillFiles(path.join(dir, entry.name), out);
    } else if (entry.isFile() && entry.name === 'SKILL.md') {
      out.push(path.join(dir, entry.name));
    }
  }
}

function displayRel(absPath, cwd) {
  const rel = path.relative(cwd, absPath);
  return (rel || path.basename(absPath)).split(path.sep).join('/');
}

/**
 * Lints a single SKILL.md file or recursively audits all SKILL.md files in a directory.
 */
export function lintSkillPath(
  targetPath,
  { cwd = process.cwd(), strict = false, maxTokens = 4000, hardMaxTokens = 16000 } = {},
) {
  const resolved = path.resolve(cwd, targetPath);
  let stat;
  try {
    stat = statSync(resolved);
  } catch {
    throw new SkillLintError(`path not found: ${targetPath}`);
  }

  let files = [];
  if (stat.isFile()) {
    files = [resolved];
  } else if (stat.isDirectory()) {
    walkSkillFiles(resolved, files);
    if (files.length === 0) {
      throw new SkillLintError(`no SKILL.md files found in ${targetPath}`);
    }
  } else {
    throw new SkillLintError(`not a file or directory: ${targetPath}`);
  }

  const results = files.map((absFile) => {
    const fileStat = statSync(absFile);
    if (fileStat.size > LIMITS.maxFileBytes) {
      throw new SkillLintError(
        `${displayRel(absFile, cwd)} exceeds maximum size limit of ${LIMITS.maxFileBytes} bytes`,
      );
    }
    const content = readFileSync(absFile, 'utf8');
    return lintSkillContent(content, {
      file: displayRel(absFile, cwd),
      baseDir: path.dirname(absFile),
      maxTokens,
      hardMaxTokens,
    });
  });

  const totalErrors = results.reduce((sum, r) => sum + r.errors, 0);
  const totalWarnings = results.reduce((sum, r) => sum + r.warnings, 0);
  const failed = totalErrors > 0 || (strict && totalWarnings > 0);

  return {
    skillguard: VERSION,
    command: 'lint',
    strict,
    skills: results,
    summary: {
      files: results.length,
      errors: totalErrors,
      warnings: totalWarnings,
      totalEstimatedTokens: results.reduce((sum, r) => sum + r.estimatedTokens, 0),
    },
    result: failed ? 'fail' : 'pass',
  };
}

export function buildLintHumanReport(report) {
  const lines = [`SkillGuard ${report.skillguard} — Skill Lint`];
  for (const skill of report.skills) {
    lines.push('');
    const badge =
      skill.errors > 0 || (report.strict && skill.warnings > 0)
        ? 'FAIL'
        : skill.warnings > 0
          ? 'WARN'
          : 'PASS';
    lines.push(`${badge} ${safeText(skill.file)} (~${skill.estimatedTokens} tokens)`);
    for (const finding of skill.findings) {
      const sev = finding.severity.toUpperCase();
      lines.push(`  [${sev}] ${finding.ruleId} (line ${finding.line}): ${safeText(finding.message)}`);
    }
  }
  lines.push('');
  lines.push(
    `Summary: ${report.summary.files} skill(s), ${report.summary.errors} error(s), ${report.summary.warnings} warning(s), ~${report.summary.totalEstimatedTokens} tokens`,
  );
  lines.push(`Result: ${report.result.toUpperCase()}`);
  return `${lines.join('\n')}\n`;
}

export function buildLintJsonReport(report) {
  return `${stableStringify(report)}\n`;
}
