# SkillGuard

Deterministic, zero-LLM test runner, static security linter, adversarial fuzzer, and native MCP server for **Agent Skills (`SKILL.md`)** and **Model Context Protocol (MCP) Tools**.

[![CI](https://img.shields.io/github/actions/workflow/status/Rizkysap-Dev/skillguard/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/Rizkysap-Dev/skillguard/actions)
[![Node](https://img.shields.io/badge/node-%3E%3D20-3b82f6?style=flat-square)](package.json)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-22c55e?style=flat-square)](package.json)
[![License](https://img.shields.io/badge/license-MIT-zinc?style=flat-square)](LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/Rizkysap-Dev/skillguard?style=social)](https://github.com/Rizkysap-Dev/skillguard)

```bash
# Run directly from GitHub without cloning (works today, zero npm publish required)
npx --yes github:Rizkysap-Dev/skillguard --version
npx --yes github:Rizkysap-Dev/skillguard lint path/to/skills/ --strict

# Or clone locally and run with Node 20+
git clone https://github.com/Rizkysap-Dev/skillguard.git && cd skillguard

# 1. Run deterministic contract assertions (exit 0 pass / 1 fail / 2 invalid)
node src/cli.js test fixtures/pass
node src/cli.js test fixtures/fail/wrong-arguments.skillguard.json

# 2. Replay a recorded live agent trace (JSON or JSONL) against a fixture contract
node src/cli.js test my-skill.skillguard.json --trace recorded-trace.jsonl

# 3. Audit SKILL.md files for prompt injection, hidden Unicode, secrets, broken links & token budget
node src/cli.js lint path/to/skills/ --strict

# 4. Audit an MCP tools/list manifest for tool poisoning, unbounded high-risk inputs & context bloat
node src/cli.js audit-mcp path/to/mcp-manifest.json

# 5. Run deterministic adversarial boundary & runtime-safety fuzzing
node src/cli.js fuzz fixtures/pass/basic.skillguard.json

# 6. Export SARIF v2.1.0 for GitHub Code Scanning or machine-readable JSON
node src/cli.js test fixtures/pass --format sarif
node src/cli.js test fixtures/pass --json

# 7. Generate a starter fixture from any SKILL.md or MCP manifest
node src/cli.js init --from-skill path/to/SKILL.md
node src/cli.js init --from-mcp path/to/mcp-manifest.json

# 8. Start the zero-dependency MCP stdio server (Antigravity, Claude Code, Cursor, SapBot)
node src/cli.js mcp
```

---

## Architecture Overview

SkillGuard verifies agent skills and MCP tool contracts in milliseconds without LLM token spend, network requests, or dynamic code execution.

<p align="center">
  <img src="docs/assets/skillguard-banner.svg" alt="SkillGuard Architecture Pipeline" width="100%">
</p>

### Key Properties

- **Zero LLM Overhead ($0.00):** No API keys, no network sockets, no external runtime dependencies.
- **Byte-Identical Determinism:** Strict object key sorting and omitted timestamps ensure byte-identical diffs across repeat runs.
- **Hard Security Boundaries:** Rejects prototype pollution (`__proto__`, `constructor`, `prototype`), recursion deeper than 12 levels, files larger than 256 KiB, and unsafe integers before running any mock call.
- **Automatic Secret Scrubbing:** High-entropy tokens (`sk-...`, `sk-ant-...`, `ghp_...`, AWS keys, JWTs, private key blocks) and sensitive keys (`password`, `token`, `secret`, `api_key`) are redacted in human reports, JSON reports, and SARIF output.
- **Cross-Agent & CI Native:** Works with Antigravity, Claude Code, Cursor, OpenBot, SapBot, and GitHub Code Scanning (SARIF v2.1.0).

---

## Commands & Exit Codes

SkillGuard implements strict Unix exit codes across all commands:

| Exit Code | Status | Description |
|:---:|:---|:---|
| `0` | **PASS** | All fixtures, lint checks, MCP audits, or fuzz invariants passed. |
| `1` | **FAIL** | Input was valid, but assertions, security checks, or fuzz invariants failed. |
| `2` | **INVALID / USAGE** | Malformed JSON/schema, limit breach, missing file, or invalid CLI flags. |

| Command | Purpose |
|:---|:---|
| `skillguard test <path> [--trace <file>] [--json \| --format sarif]` | Run fixture assertions (mock replay or live recorded `--trace` JSON/JSONL). |
| `skillguard lint <SKILL.md \| dir> [--strict] [--max-tokens <n>]` | Static security, frontmatter, broken-link, secret, and token-budget audit for Agent Skills. |
| `skillguard audit-mcp <manifest.json> [--strict] [--max-tokens <n>]` | Static tool-poisoning, schema hygiene, secret, and context-bloat audit for MCP servers. |
| `skillguard fuzz <fixture \| manifest> [--max-cases <n>]` | Two-lane deterministic fuzzer (`schema-guard` rejection + `runtime-safety` determinism). |
| `skillguard init --from-skill <SKILL.md> \| --from-mcp <manifest.json>` | Deterministically generate a validated SkillGuard v1 fixture. |
| `skillguard mcp` | Start the zero-dependency JSON-RPC 2.0 MCP stdio server exposing all 5 tools to AI agents. |

---

## Fixture Specification

Fixtures are declarative JSON files (`*.skillguard.json`) defining mock tool behaviors, simulated call sequences, and security/contract assertions.

```json
{
  "version": 1,
  "name": "weather-skill-test",
  "tools": {
    "weather.get": { "result": { "city": "Bandung", "tempC": 24 } },
    "db.write": { "throws": { "message": "read-only mode", "code": 403 } }
  },
  "cases": [
    {
      "name": "calls weather safely and never mutates database",
      "calls": [
        { "tool": "weather.get", "arguments": { "city": "Bandung" } }
      ],
      "expect": {
        "mode": "exact",
        "forbid": ["db.write"],
        "calls": [
          {
            "tool": "weather.get",
            "arguments": { "city": "Bandung" },
            "expectResult": { "city": "Bandung", "tempC": 24 }
          }
        ]
      }
    }
  ]
}
```

### Matcher Rules

- **`mode: "exact"` (default):** Requires a 1-to-1 match on call count, tool names, and arguments in order.
- **`mode: "contains"`:** Allows extra surrounding calls, ensuring the expected sequence appears in order — with closest-call argument diffs when an assertion misses.
- **`forbid: ["tool.a", ...]`:** Negative security policy assertion; fails if any forbidden tool is invoked anywhere in the trace.
- **`match: "subset"`:** Asserts only specified argument (or `expectResult`) keys, ignoring dynamic fields like timestamps or request IDs.
- **Wildcard Arguments:** Omitting `arguments` in an expected call matches any parameter payload.
- **Throws & Error/Result Assertions:** Declare `"throws": { "message": "error text", "code": 500 }` (or string code like `"E_RATE_LIMIT"`) on a mock tool, and verify via `"expectError": true | false | { "message": "...", "code": 500 }` or `"expectResult"`.

---

## Native MCP Server (`skillguard mcp`)

Connect SkillGuard directly to Antigravity, Claude Code, Cursor, or any MCP host so agents can self-test and harden skills/MCPs deterministically inside their own loop:

```json
{
  "mcpServers": {
    "skillguard": {
      "command": "npx",
      "args": ["--yes", "github:Rizkysap-Dev/skillguard", "mcp"]
    }
  }
}
```

Or point directly to a local clone (`"command": "node", "args": ["/path/to/skillguard/src/cli.js", "mcp"]`).

Exposed tools: `skillguard_test`, `skillguard_lint_skill`, `skillguard_audit_mcp`, `skillguard_init`, `skillguard_fuzz`. See [docs/mcp-server.md](docs/mcp-server.md) for details.

---

## Programmatic API

```js
import {
  runFixtureSource,
  lintSkillPath,
  auditMcpManifest,
  fuzzFixtureSource,
} from 'skillguard';
```

Full TypeScript declarations are bundled in `types/index.d.ts`.

---

## Resource Limits

To prevent DoS and resource exhaustion when evaluating untrusted fixtures or manifests, SkillGuard enforces:
- File size <= 256 KiB
- Object/array nesting depth <= 12
- String length <= 8,192 characters
- Array length <= 500 elements
- Object keys <= 200 keys
- Declared tools <= 64
- Cases per fixture <= 200
- Calls per case <= 100
- Total JSON AST nodes <= 50,000 (short-circuit enforced)

---

## Documentation

- [Architecture & Runtime Specification](docs/spec-architecture.md)
- [Fixture Authoring Guide & Recipes](docs/fixture-guide.md)
- [Agent Skill Adapter Specification](docs/openbot-adapter.md)
- [MCP Tool Adapter Specification](docs/mcp-adapter.md)
- [Adversarial Fuzzer Guide](docs/fuzzer-guide.md)
- [MCP Server Integration Guide](docs/mcp-server.md)

---

## Development

Requires Node.js 20+. Zero external dependencies.

```bash
# Run full unit, security, linter, fuzzer, MCP server, and install tests
npm test

# Run CI verification pipeline
npm run test:ci
```
