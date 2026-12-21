# SkillGuard Deterministic Fuzzer Guide

> **Version:** 0.2.0
> **Command:** `skillguard fuzz <fixture-or-mcp-manifest> [--max-cases <n>] [--json | --format sarif]`

## Overview

SkillGuard's fuzzer (`src/fuzzer/mutators.js` + `src/fuzzer/runner.js`) stress-tests tool contracts and security boundaries deterministically with **$0.00 LLM cost** and **zero randomness**. Repeat runs against the same target always generate the exact same mutation corpus in the exact same order.

## Two-Lane Security Verification

Every generated mutation is automatically classified into one of two lanes:

1. **Schema-Guard Lane (`schema-guard`):**
   - Payloads containing prototype-pollution keys (`__proto__`, `constructor`, `prototype`), non-finite numbers (`NaN`, `Infinity`), unsafe integers, excessive nesting depth (`> 12`), oversized strings (`> 8,192`), or excessive keys/arrays (`> 200` / `> 500`).
   - **Invariant:** `validateFixture` MUST reject 100% of these payloads and `Object.prototype` MUST remain unpolluted.

2. **Runtime-Safety Lane (`runtime-safety`):**
   - JSON-safe adversarial inputs: SQL injection mocks, path traversal (`../../../../etc/passwd`), shell metacharacters, XSS strings, null bytes, RTL/bidirectional Unicode overrides, ANSI escape sequences, boundary numbers (`0`, `-1`, `MAX_SAFE_INTEGER`), missing required keys, and unexpected keys.
   - **Invariants:**
     - Zero uncaught exceptions during mock dispatch, matching, or report generation.
     - Zero raw terminal control or bidirectional formatting characters emitted in human or JSON reports.
     - Byte-identical output across repeated runs.

## CLI Usage

```bash
# Fuzz a SkillGuard fixture
node src/cli.js fuzz fixtures/pass/basic.skillguard.json

# Fuzz an MCP tools/list manifest directly (auto-detected)
node src/cli.js fuzz path/to/mcp-manifest.json --max-cases 250

# Emit machine-readable JSON or SARIF v2.1.0
node src/cli.js fuzz fixtures/pass/basic.skillguard.json --json
node src/cli.js fuzz fixtures/pass/basic.skillguard.json --format sarif
```

## Exit Codes

- `0`: All schema-guard and runtime-safety invariants held.
- `1`: One or more security or determinism invariants were violated (`SG-FUZZ-001`..`005`).
- `2`: Target file missing, malformed JSON, or invalid baseline fixture.
