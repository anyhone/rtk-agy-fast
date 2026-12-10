# rtk-agy-fast

A standalone [Antigravity](https://antigravity.google/) `PreToolUse` hook plugin that bridges **[agy-fast](https://github.com/INK-Q/agy-fast)** bulk shell execution with **rtk** (`rtk rewrite`), without modifying any files inside either plugin.

## Why

The `rtk` Antigravity plugin only hooks `run_command` (`args.CommandLine`). When `agy-fast` executes commands via its MCP tools—`run_checks` (`commands[]`) and `apply_edits` (`verify`)—those commands bypass `rtk`, losing:

- `rtk`'s domain-specific semantic output compression (especially valuable on verbose test/build failures and `outputMode: "full"`),
- unified `rtk gain` token-savings tracking, and
- `rtk` deny rules (both pipeline and non-pipeline).

`rtk-agy-fast` intercepts `agy-fast`'s MCP tool calls in `PreToolUse`, runs `rtk rewrite -- <cmd>` in parallel across every command, and returns Antigravity's `overwrite` payload so `agy-fast` executes the rewritten commands directly.

## Features

- **Zero edits to `agy-fast` or `rtk`** — survives updates to both plugins cleanly.
- **Zero extra prompt tokens** — ships no `rules/AGENTS.md` (relies on `rtk`'s existing rule and Antigravity's built-in rewrite notice).
- **Covers eager and lazy MCP calls**:
  - `mcp_agy-fast_fast_run_checks` (`commands[]` as strings, `{ name, command, cwd, timeoutSec }` objects, or JSON-encoded array strings)
  - `mcp_agy-fast_fast_apply_edits` (`verify` as string or `{ command, cwd, timeoutSec }` object)
  - `call_mcp_tool` targeting `agy-fast_fast` (`run_checks` / `apply_edits`)
- **Faithful `rtk rewrite` exit-code handling**:
  - Exit `0` / `3`: rewrites command when output differs from input (`rtk bypass ...` and already-prefixed `rtk ...` pass through unchanged; `overwrite` is omitted if nothing changed).
  - Exit `1`: passes through unchanged (for `run_checks`, leading/trailing whitespace and BOM are trimmed to match `agy-fast`, emitting a normalized `overwrite` when padding was stripped).
  - Exit `2`: denies the entire tool call naming the offending command—using `rtk`'s stdout message for pipeline deny rules, or a fallback reason (`matched an rtk deny rule`) when stdout is empty or whitespace-only (non-pipeline deny rules).
  - Missing `rtk` binary, timeout, or invalid input: fails open (`{"decision":"allow"}`).

## Prerequisites

- Antigravity with both `agy-fast` and `rtk` plugins installed
- `rtk` CLI available on `PATH`
- Node.js >= 20

## Installation

Clone directly into Antigravity's global plugins directory:

```bash
git clone https://github.com/anyhone/rtk-agy-fast.git ~/.gemini/config/plugins/rtk-agy-fast
```

Then **start a new Antigravity session** (plugins and hooks load at session start).

Verify discovery:

```bash
agy plugin list
```

Toggle on/off anytime without uninstalling:

```bash
agy plugin disable rtk-agy-fast
agy plugin enable rtk-agy-fast
```

## Testing

Zero external dependencies — uses Node's built-in test runner (`node --test`).

Run deterministic contract tests (uses a stub `rtk` binary, works in CI without `rtk` installed):

```bash
node --test tests/rewrite.contract.test.mjs
```

Run the full suite including live integration tests against your installed `rtk`:

```bash
node --test
```

## License

[MIT](./LICENSE)
