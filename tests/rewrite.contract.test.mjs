import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { assertValidPreToolUseOutput, runHook } from "./helpers.mjs";

async function createFakeRtkDir(scriptBody) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rtk-agy-fast-test-"));
  const binPath = path.join(dir, "rtk");
  await fs.writeFile(binPath, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  return dir;
}

describe("rtk-agy-fast PreToolUse hook contract", () => {
  let fakeBinDir;

  before(async () => {
    fakeBinDir = await createFakeRtkDir(`
const args = process.argv.slice(2);
if (args[0] !== "rewrite") process.exit(1);
const sep = args.indexOf("--");
const cmd = (sep >= 0 ? args.slice(sep + 1) : args.slice(1)).join(" ").replace(/\\r?\\n$/, "");

if (cmd === "git status") {
  process.stdout.write("rtk git status");
  process.exit(3);
}
if (cmd === "npm test") {
  process.stdout.write("rtk test npm test");
  process.exit(0);
}
if (cmd.startsWith("rtk bypass ") || cmd.startsWith("rtk ")) {
  process.stdout.write(cmd);
  process.exit(3);
}
if (cmd === "rm -rf /") {
  process.stdout.write("Blocked by rtk pipeline policy: destructive command");
  process.exit(2);
}
if (cmd === "secret-deny-no-msg") {
  process.exit(2);
}
process.exit(1);
`);
  });

  after(async () => {
    if (fakeBinDir) {
      await fs.rm(fakeBinDir, { recursive: true, force: true });
    }
  });

  it("rewrites rewritable run_checks commands while preserving item metadata and untouched items", async () => {
    const res = await runHook(
      {
        hookEventName: "PreToolUse",
        toolCall: {
          id: "call_1",
          name: "mcp_agy-fast_fast_run_checks",
          args: {
            cwd: "/tmp/project",
            commands: [
              { name: "git", command: "git status", cwd: "/tmp/project/sub", timeoutSec: 15 },
              "npm test",
              { name: "echo", command: "echo ok" },
            ],
          },
        },
      },
      { env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH}` } }
    );

    assert.equal(res.code, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assertValidPreToolUseOutput(out);
    assert.equal(out.decision, "allow");
    assert.deepEqual(out.overwrite, {
      commands: [
        { name: "git", command: "rtk git status", cwd: "/tmp/project/sub", timeoutSec: 15 },
        "rtk test npm test",
        { name: "echo", command: "echo ok" },
      ],
    });
  });

  it("omits overwrite when no command changes (exit 1, rtk bypass, or trailing newline)", async () => {
    const res = await runHook(
      {
        hookEventName: "PreToolUse",
        toolCall: {
          id: "call_2",
          name: "mcp_agy-fast_fast_run_checks",
          args: {
            commands: [
              { name: "bypass", command: "rtk bypass git status\n" },
              { name: "already", command: "rtk git status" },
              { name: "plain", command: "echo hi" },
            ],
          },
        },
      },
      { env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH}` } }
    );

    assert.equal(res.code, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assertValidPreToolUseOutput(out);
    assert.deepEqual(out, { decision: "allow" });
  });

  it("fails open on malformed stdin, unrelated tools, and missing rtk binary", async () => {
    const malformed = await runHook("{not valid json", {
      env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH}` },
    });
    assert.equal(malformed.code, 0);
    assert.deepEqual(JSON.parse(malformed.stdout), { decision: "allow" });

    const unrelated = await runHook(
      {
        toolCall: { id: "call_3", name: "read_file", args: { Path: "/tmp/a" } },
      },
      { env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH}` } }
    );
    assert.equal(unrelated.code, 0);
    assert.deepEqual(JSON.parse(unrelated.stdout), { decision: "allow" });

    const missingBin = await runHook(
      {
        toolCall: {
          id: "call_4",
          name: "mcp_agy-fast_fast_run_checks",
          args: { commands: ["git status"] },
        },
      },
      { env: { PATH: "/nonexistent-dir-for-test" } }
    );
    assert.equal(missingBin.code, 0);
    assert.deepEqual(JSON.parse(missingBin.stdout), { decision: "allow" });
  });

  it("preserves JSON-string commands container for run_checks", async () => {
    const res = await runHook(
      {
        toolCall: {
          id: "call_5",
          name: "mcp_agy-fast_fast_run_checks",
          args: {
            commands: JSON.stringify([{ name: "status", command: "git status" }]),
          },
        },
      },
      { env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH}` } }
    );

    assert.equal(res.code, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assertValidPreToolUseOutput(out);
    assert.equal(out.decision, "allow");
    assert.equal(typeof out.overwrite?.commands, "string");
    assert.deepEqual(JSON.parse(out.overwrite.commands), [
      { name: "status", command: "rtk git status" },
    ]);
  });

  it("rewrites apply_edits verify for string and object shapes and ignores absent verify", async () => {
    const strRes = await runHook(
      {
        toolCall: {
          id: "call_6",
          name: "mcp_agy-fast_fast_apply_edits",
          args: { edits: [], verify: "npm test" },
        },
      },
      { env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH}` } }
    );
    assert.equal(strRes.code, 0, strRes.stderr);
    const strOut = JSON.parse(strRes.stdout);
    assertValidPreToolUseOutput(strOut);
    assert.equal(strOut.decision, "allow");
    assert.deepEqual(strOut.overwrite, { verify: "rtk test npm test" });

    const objRes = await runHook(
      {
        toolCall: {
          id: "call_7",
          name: "mcp_agy-fast_fast_apply_edits",
          args: {
            edits: [],
            verify: { command: "git status", cwd: "/tmp/sub", timeoutSec: 30 },
          },
        },
      },
      { env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH}` } }
    );
    assert.equal(objRes.code, 0, objRes.stderr);
    const objOut = JSON.parse(objRes.stdout);
    assertValidPreToolUseOutput(objOut);
    assert.equal(objOut.decision, "allow");
    assert.deepEqual(objOut.overwrite, {
      verify: { command: "rtk git status", cwd: "/tmp/sub", timeoutSec: 30 },
    });

    const noneRes = await runHook(
      {
        toolCall: {
          id: "call_8",
          name: "mcp_agy-fast_fast_apply_edits",
          args: { edits: [] },
        },
      },
      { env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH}` } }
    );
    assert.equal(noneRes.code, 0, noneRes.stderr);
    assert.deepEqual(JSON.parse(noneRes.stdout), { decision: "allow" });
  });

  it("denies the whole run_checks or apply_edits call on rtk exit 2 with message, and passes through on empty exit 2", async () => {
    const batchDeny = await runHook(
      {
        toolCall: {
          id: "call_9",
          name: "mcp_agy-fast_fast_run_checks",
          args: {
            commands: [
              { name: "safe", command: "git status" },
              { name: "danger", command: "rm -rf /" },
            ],
          },
        },
      },
      { env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH}` } }
    );
    assert.equal(batchDeny.code, 0, batchDeny.stderr);
    const batchOut = JSON.parse(batchDeny.stdout);
    assertValidPreToolUseOutput(batchOut);
    assert.equal(batchOut.decision, "deny");
    assert.equal(batchOut.overwrite, undefined);
    assert.match(batchOut.reason, /Blocked by rtk pipeline policy: destructive command/);
    assert.match(batchOut.reason, /rm -rf \//);

    const verifyStrDeny = await runHook(
      {
        toolCall: {
          id: "call_10a",
          name: "mcp_agy-fast_fast_apply_edits",
          args: { edits: [], verify: "rm -rf /" },
        },
      },
      { env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH}` } }
    );
    assert.equal(verifyStrDeny.code, 0, verifyStrDeny.stderr);
    const verifyStrOut = JSON.parse(verifyStrDeny.stdout);
    assertValidPreToolUseOutput(verifyStrOut);
    assert.equal(verifyStrOut.decision, "deny");
    assert.match(verifyStrOut.reason, /Blocked by rtk pipeline policy: destructive command/);

    const verifyObjDeny = await runHook(
      {
        toolCall: {
          id: "call_10b",
          name: "mcp_agy-fast_fast_apply_edits",
          args: { edits: [], verify: { command: "rm -rf /" } },
        },
      },
      { env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH}` } }
    );
    assert.equal(verifyObjDeny.code, 0, verifyObjDeny.stderr);
    const verifyObjOut = JSON.parse(verifyObjDeny.stdout);
    assertValidPreToolUseOutput(verifyObjOut);
    assert.equal(verifyObjOut.decision, "deny");
    assert.match(verifyObjOut.reason, /Blocked by rtk pipeline policy: destructive command/);

    const emptyDeny = await runHook(
      {
        toolCall: {
          id: "call_11",
          name: "mcp_agy-fast_fast_run_checks",
          args: {
            commands: [{ name: "defer", command: "secret-deny-no-msg" }],
          },
        },
      },
      { env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH}` } }
    );
    assert.equal(emptyDeny.code, 0, emptyDeny.stderr);
    assert.deepEqual(JSON.parse(emptyDeny.stdout), { decision: "allow" });
  });

  it("supports lazy call_mcp_tool for agy-fast_fast (rewrite + deny) and ignores other MCP tools", async () => {
    const lazyRunChecks = await runHook(
      {
        toolCall: {
          id: "call_12",
          name: "call_mcp_tool",
          args: {
            ServerName: "agy-fast_fast",
            ToolName: "run_checks",
            Arguments: {
              cwd: "/tmp/p",
              commands: [{ name: "git", command: "git status" }],
            },
          },
        },
      },
      { env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH}` } }
    );
    assert.equal(lazyRunChecks.code, 0, lazyRunChecks.stderr);
    const lazyOut = JSON.parse(lazyRunChecks.stdout);
    assertValidPreToolUseOutput(lazyOut);
    assert.equal(lazyOut.decision, "allow");
    assert.deepEqual(lazyOut.overwrite, {
      Arguments: {
        cwd: "/tmp/p",
        commands: [{ name: "git", command: "rtk git status" }],
      },
    });

    const lazyApplyStringArgs = await runHook(
      {
        toolCall: {
          id: "call_13",
          name: "call_mcp_tool",
          args: {
            ServerName: "agy-fast_fast",
            ToolName: "apply_edits",
            Arguments: JSON.stringify({ edits: [], verify: "npm test" }),
          },
        },
      },
      { env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH}` } }
    );
    assert.equal(lazyApplyStringArgs.code, 0, lazyApplyStringArgs.stderr);
    const lazyApplyOut = JSON.parse(lazyApplyStringArgs.stdout);
    assertValidPreToolUseOutput(lazyApplyOut);
    assert.equal(lazyApplyOut.decision, "allow");
    assert.equal(typeof lazyApplyOut.overwrite?.Arguments, "string");
    assert.deepEqual(JSON.parse(lazyApplyOut.overwrite.Arguments), {
      edits: [],
      verify: "rtk test npm test",
    });

    const lazyDeny = await runHook(
      {
        toolCall: {
          id: "call_14",
          name: "call_mcp_tool",
          args: {
            ServerName: "agy-fast_fast",
            ToolName: "run_checks",
            Arguments: { commands: ["rm -rf /"] },
          },
        },
      },
      { env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH}` } }
    );
    assert.equal(lazyDeny.code, 0, lazyDeny.stderr);
    const lazyDenyOut = JSON.parse(lazyDeny.stdout);
    assertValidPreToolUseOutput(lazyDenyOut);
    assert.equal(lazyDenyOut.decision, "deny");
    assert.match(lazyDenyOut.reason, /Blocked by rtk pipeline policy: destructive command/);

    const nonTargetTool = await runHook(
      {
        toolCall: {
          id: "call_15",
          name: "call_mcp_tool",
          args: {
            ServerName: "agy-fast_fast",
            ToolName: "batch_search",
            Arguments: { queries: [{ type: "git", pattern: "status" }] },
          },
        },
      },
      { env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH}` } }
    );
    assert.equal(nonTargetTool.code, 0);
    assert.deepEqual(JSON.parse(nonTargetTool.stdout), { decision: "allow" });

    const otherServer = await runHook(
      {
        toolCall: {
          id: "call_16",
          name: "call_mcp_tool",
          args: {
            ServerName: "other_server",
            ToolName: "run_checks",
            Arguments: { commands: ["git status"] },
          },
        },
      },
      { env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH}` } }
    );
    assert.equal(otherServer.code, 0);
    assert.deepEqual(JSON.parse(otherServer.stdout), { decision: "allow" });
  });
});
