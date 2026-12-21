# Changelog

All notable changes to SkillGuard will be documented in this file.

## [0.2.0] - 2026-12-22

### Added

- **Static `SKILL.md` Security & Quality Linter (`skillguard lint`):** Deterministic auditing for YAML frontmatter hygiene, hidden zero-width/bidirectional Unicode characters, hardcoded secret detection, prompt-injection & dangerous remote-shell patterns (`curl | sh`, host credential exfiltration), broken relative links, and context token budgets (`--strict`, `--max-tokens`).
- **Static MCP Manifest Security Auditor (`skillguard audit-mcp`):** Detects MCP tool poisoning (`<IMPORTANT>`, instruction override, cross-tool hijacking, covert exfiltration), hidden Unicode, hardcoded secrets, duplicate tool names, dangling `required` keys, unbounded parameters on high-risk tools, and per-tool / total schema context bloat.
- **Deterministic Two-Lane Fuzzer CLI (`skillguard fuzz`):** Connects `src/fuzzer/mutators.js` to the CLI with explicit `schema-guard` rejection verification and `runtime-safety` determinism/terminal-sanitization verification. Supports both `*.skillguard.json` fixtures and MCP manifests.
- **Live Trace Replay (`skillguard test --trace <file>`):** Evaluates recorded JSON or JSONL agent tool-call traces against declarative fixture contracts with zero LLM calls.
- **Negative Security & Result/Error Assertions:** Added `expect.forbid` (forbidden tool policy), `expectError` (boolean or `{ message, code }`), and `expectResult` in fixture contracts.
- **SARIF v2.1.0 Reporting (`--format sarif`):** Native SARIF output across `test`, `lint`, `audit-mcp`, and `fuzz` for GitHub Code Scanning and CI pipelines.
- **Native Zero-Dependency MCP Server (`skillguard mcp`):** Stdio JSON-RPC 2.0 server exposing `skillguard_test`, `skillguard_lint_skill`, `skillguard_audit_mcp`, `skillguard_init`, and `skillguard_fuzz` to Antigravity, Claude Code, Cursor, and custom agent runtimes.
- **Programmatic API & TypeScript Declarations:** Added `src/index.js`, `package.json` `exports`, and `types/index.d.ts`.
- **Cross-Agent Skill Adapter (`src/adapters/skill.js`):** Generalizes `SKILL.md` ingestion across Antigravity, Claude Code, Cursor, and OpenBot (while retaining `src/adapters/openbot.js` as a backward-compatible re-export).

### Fixed

- **Security — Path Traversal in `init --from-skill`:** Strictly sanitizes derived filenames from `SKILL.md` frontmatter `name` and verifies default outputs remain inside the target skill directory.
- **False-Positive Prototype-Pollution Check in MCP Adapter:** Removed raw string regex that falsely rejected valid MCP tool descriptions mentioning `"prototype":` or `"constructor":`; structural `Object.getOwnPropertyNames` validation now checks actual JSON keys accurately.
- **`throws.code` Schema Parity:** `throws.code` now accepts both safe integers (e.g., `500`, `403`) and strings, matching documentation and HTTP/JSON-RPC conventions.
- **Short-Circuit `maxNodes` Traversal:** `validateFixture` now returns immediately once `LIMITS.maxNodes` is exceeded.
- **Improved `contains` Mode Diagnostics:** Near-miss calls with the same tool name now report the exact redacted argument/error diff instead of only stating the call was missing.
- **Post-Generation Fixture Validation:** Both `generateSkillFixture` and `initMcpFixture` validate generated fixtures before returning or writing to disk.

### Changed

- Upgraded `.github/workflows/ci.yml` to a cross-platform matrix (Ubuntu, macOS, Windows across Node 20 and 22) with fuzzer and SARIF contract checks.
- Removed stale duplicate draft `docs/launch/reddit-locallama.md` and cleaned internal tracking metadata.

## [0.1.0] - 2026-11-05

### Added

- **Core CLI** (`skillguard` bin, `test` command): deterministic local runner for agent skills and MCP tool fixtures, with strict exit codes — `0` (PASS), `1` (FAIL), `2` (INVALID/USAGE).
- **Zero-token mock runner**: complete suite executes in under 1 second, costs `$0.00` tokens, requires no API keys, and is fully airgapped (zero network egress).
- **Schema validator**: strict pre-execution fixture validation — version integrity, unknown keys, unsafe integers, JSON depth/size limits, tool-definition conflicts, and unknown tool references.
- **Secret redaction**: automatic multi-layer scrubbing of high-entropy tokens, sensitive keys (`password`, `token`, `secret`, `apikey`), and copula-text assignments in failure diffs.
- **Matching strategies**: exact (default), contains, subset arguments, wildcard arguments, and tool-throws simulation.
- **Machine-readable CI output**: `--json` flag for dashboards and bots.
- **GitHub Actions CI**: `.github/workflows/ci.yml` running the unit/security suite plus pass/fail/invalid exit-code contracts.

### Security

- Resource limits enforced before execution: file <= 256 KiB, JSON depth <= 12, string <= 8,192 chars, array <= 500 items, object <= 200 keys, tools <= 64, cases <= 200, calls <= 100 per case, JSON nodes <= 50,000.
- Prototype defense: `__proto__`, `prototype`, and `constructor` keys rejected.
- Terminal armor: ANSI escapes and directional control characters sanitized.

### Tests

- 72 unit and security tests passing (`npm test`), covering the core runner, schema, redaction, CLI, runner, and security suites.

[0.2.0]: https://github.com/Rizkysap-Dev/skillguard/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Rizkysap-Dev/skillguard/releases/tag/v0.1.0
