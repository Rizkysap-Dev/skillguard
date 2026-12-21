# SkillGuard MCP Server Guide

> **Version:** 0.2.0
> **Command:** `skillguard mcp` (JSON-RPC 2.0 over stdio, zero external dependencies)

## Overview

`skillguard mcp` turns SkillGuard into a local, airgapped **Model Context Protocol (MCP)** server. AI coding agents (Antigravity, Claude Code, Cursor, SapBot, SapCode) can write or update a `SKILL.md` or MCP server and immediately invoke SkillGuard tools inside their own loop to verify security, contracts, and token budgets deterministically.

## Configuration

Add SkillGuard to your MCP client configuration:

```json
{
  "mcpServers": {
    "skillguard": {
      "command": "node",
      "args": ["/absolute/path/to/skillguard/src/cli.js", "mcp"]
    }
  }
}
```

Or run directly from GitHub via `npx` (works immediately, zero local clone required):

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

## Exposed Tools

| Tool Name | Purpose |
|:---|:---|
| `skillguard_test` | Execute a `*.skillguard.json` fixture (path or inline JSON) with optional `--trace` replay. |
| `skillguard_lint_skill` | Audit a `SKILL.md` file, directory, or inline markdown for frontmatter, prompt injection, hidden Unicode, secrets, broken links, and token budget. |
| `skillguard_audit_mcp` | Audit an MCP `tools/list` manifest file or inline object for tool poisoning, schema hygiene, embedded secrets, and context bloat. |
| `skillguard_init` | Generate a validated SkillGuard v1 fixture from a `SKILL.md` or MCP manifest (read-only by default; set `write: true` to save). |
| `skillguard_fuzz` | Run deterministic two-lane boundary and runtime-safety fuzzing against a fixture or MCP manifest. |

## Security Properties

- **Zero network egress:** Pure local Node.js runtime; no HTTP/TLS/DNS calls.
- **Zero LLM calls:** Every tool returns deterministic JSON in milliseconds.
- **Redacted outputs:** All errors and diffs pass through SkillGuard's secret scrubber and terminal sanitizer before being returned over stdio.
- **Transport support:** Accepts both standard MCP newline-delimited JSON-RPC (`\n`) and `Content-Length` framed JSON-RPC messages.
