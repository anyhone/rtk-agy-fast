import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { HOOK_SCRIPT, PLUGIN_ROOT, runHookJson } from "./helpers.mjs";

const FAKE_RTK_PARSE_CMD = `
const args = process.argv.slice(2);
const sep = args.indexOf("--");
const cmd = (sep >= 0 ? args.slice(sep + 1) : args.slice(1)).join(" ").replace(/\\r?\\n$/, "");
`;

async function createFakeRtkDir(scriptBody) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rtk-agy-fast-test-"));
  const binPath = path.join(dir, "rtk");
  await fs.writeFile(binPath, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  return dir;
}

async function withFakeRtkDir(scriptBody, fn) {
  const dir = await createFakeRtkDir(scriptBody);
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe("rtk-agy-fast PreToolUse hook contract", () => {
  let fakeBinDir;

  const runWithFakeRtk = (payload) =>
    runHookJson(payload, { env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH}` } });

  before(async () => {
    fakeBinDir = await createFakeRtkDir(`
${FAKE_RTK_PARSE_CMD}
if (args[0] !== "rewrite") process.exit(1);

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
if (cmd === "secret-deny-whitespace-msg") {
  process.stdout.write("   \\n");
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

  it("has valid plugin.json and hooks.json matching only target MCP tools", async () => {
    const pluginJson = JSON.parse(
      await fs.readFile(path.join(PLUGIN_ROOT, "plugin.json"), "utf8")
    );
    assert.equal(pluginJson.name, "rtk-agy-fast");

    const hooksJson = JSON.parse(
      await fs.readFile(path.join(PLUGIN_ROOT, "hooks.json"), "utf8")
    );
    const group = hooksJson["rtk-agy-fast-rewrite"]?.PreToolUse?.[0];
    assert.ok(group, "Expected PreToolUse hook group");
    const matcher = new RegExp(group.matcher);

    assert.equal(matcher.test("mcp_agy-fast_fast_run_checks"), true);
    assert.equal(matcher.test("mcp_agy-fast_fast_apply_edits"), true);
    assert.equal(matcher.test("call_mcp_tool"), true);
    assert.equal(matcher.test("run_command"), false);
    assert.equal(matcher.test("read_file"), false);
    assert.equal(matcher.test("mcp_agy-fast_fast_batch_search"), false);
  });

  it("rewrites rewritable run_checks commands while preserving item metadata and untouched items", async () => {
    const out = await runWithFakeRtk({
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
    });

    assert.equal(out.decision, "allow");
    assert.deepEqual(out.overwrite, {
      commands: [
        { name: "git", command: "rtk git status", cwd: "/tmp/project/sub", timeoutSec: 15 },
        "rtk test npm test",
        { name: "echo", command: "echo ok" },
      ],
    });
  });

  it("omits overwrite when no command changes (exit 1 or unpadded rtk bypass; trailing newline on apply_edits verify)", async () => {
    const out = await runWithFakeRtk({
      hookEventName: "PreToolUse",
      toolCall: {
        id: "call_2",
        name: "mcp_agy-fast_fast_run_checks",
        args: {
          commands: [
            { name: "bypass", command: "rtk bypass git status" },
            { name: "already", command: "rtk git status" },
            { name: "plain", command: "echo hi" },
          ],
        },
      },
    });

    assert.deepEqual(out, { decision: "allow" });

    const verifyNewlineOut = await runWithFakeRtk({
      hookEventName: "PreToolUse",
      toolCall: {
        id: "call_2b",
        name: "mcp_agy-fast_fast_apply_edits",
        args: { edits: [], verify: "rtk bypass git status\n" },
      },
    });
    assert.deepEqual(verifyNewlineOut, { decision: "allow" });
  });

  it("fails open on malformed stdin, unrelated tools, and missing rtk binary", async () => {
    const malformed = await runWithFakeRtk("{not valid json");
    assert.deepEqual(malformed, { decision: "allow" });

    const unrelated = await runWithFakeRtk({
      toolCall: { id: "call_3", name: "read_file", args: { Path: "/tmp/a" } },
    });
    assert.deepEqual(unrelated, { decision: "allow" });

    const missingBin = await runHookJson(
      {
        toolCall: {
          id: "call_4",
          name: "mcp_agy-fast_fast_run_checks",
          args: { commands: ["git status"] },
        },
      },
      { env: { PATH: "/nonexistent-dir-for-test" } }
    );
    assert.deepEqual(missingBin, { decision: "allow" });
  });

  it("preserves JSON-string commands container for run_checks", async () => {
    const out = await runWithFakeRtk({
      toolCall: {
        id: "call_5",
        name: "mcp_agy-fast_fast_run_checks",
        args: {
          commands: JSON.stringify([{ name: "status", command: "git status" }]),
        },
      },
    });

    assert.equal(out.decision, "allow");
    assert.equal(typeof out.overwrite?.commands, "string");
    assert.deepEqual(JSON.parse(out.overwrite.commands), [
      { name: "status", command: "rtk git status" },
    ]);
  });

  it("parses JSON-string commands padded with non-JSON ECMAScript whitespace (NBSP, BOM) for rewrite and deny", async () => {
    const rewriteOut = await runWithFakeRtk({
      toolCall: {
        id: "call_5b",
        name: "mcp_agy-fast_fast_run_checks",
        args: {
          commands: `\u00a0${JSON.stringify([{ name: "status", command: "git status" }])}\uFEFF`,
        },
      },
    });

    assert.equal(rewriteOut.decision, "allow");
    assert.equal(typeof rewriteOut.overwrite?.commands, "string");
    assert.deepEqual(JSON.parse(rewriteOut.overwrite.commands), [
      { name: "status", command: "rtk git status" },
    ]);

    const denyOut = await runWithFakeRtk({
      toolCall: {
        id: "call_5c",
        name: "mcp_agy-fast_fast_run_checks",
        args: {
          commands: `\uFEFF${JSON.stringify([{ name: "danger", command: "rm -rf /" }])}\u00a0`,
        },
      },
    });

    assert.equal(denyOut.decision, "deny");
    assert.equal(denyOut.overwrite, undefined);
    assert.match(denyOut.reason, /Blocked by rtk pipeline policy: destructive command/);
  });

  it("trims BOM and whitespace on run_checks commands before rtk evaluation (rewrite, deny, and normalize-only overwrite)", async () => {
    const rewriteOut = await runWithFakeRtk({
      toolCall: {
        id: "call_5d",
        name: "mcp_agy-fast_fast_run_checks",
        args: {
          commands: [
            "\uFEFFgit status",
            { name: "test", command: "npm test\uFEFF", timeoutSec: 20 },
            { name: "plain", command: "\uFEFFecho ok\uFEFF" },
          ],
        },
      },
    });

    assert.equal(rewriteOut.decision, "allow");
    assert.deepEqual(rewriteOut.overwrite, {
      commands: [
        "rtk git status",
        { name: "test", command: "rtk test npm test", timeoutSec: 20 },
        { name: "plain", command: "echo ok" },
      ],
    });

    const normOut = await runWithFakeRtk({
      toolCall: {
        id: "call_5e",
        name: "mcp_agy-fast_fast_run_checks",
        args: {
          commands: ["\uFEFFecho only-normalized"],
        },
      },
    });

    assert.equal(normOut.decision, "allow");
    assert.deepEqual(normOut.overwrite, {
      commands: ["echo only-normalized"],
    });

    const denyOut = await runWithFakeRtk({
      toolCall: {
        id: "call_5f",
        name: "mcp_agy-fast_fast_run_checks",
        args: {
          commands: [{ name: "danger", command: "\uFEFFrm -rf /" }],
        },
      },
    });

    assert.equal(denyOut.decision, "deny");
    assert.equal(denyOut.overwrite, undefined);
    assert.match(denyOut.reason, /Blocked by rtk pipeline policy: destructive command/);
  });

  it("rewrites apply_edits verify for string and object shapes and ignores absent verify", async () => {
    const strOut = await runWithFakeRtk({
      toolCall: {
        id: "call_6",
        name: "mcp_agy-fast_fast_apply_edits",
        args: { edits: [], verify: "npm test" },
      },
    });
    assert.equal(strOut.decision, "allow");
    assert.deepEqual(strOut.overwrite, { verify: "rtk test npm test" });

    const objOut = await runWithFakeRtk({
      toolCall: {
        id: "call_7",
        name: "mcp_agy-fast_fast_apply_edits",
        args: {
          edits: [],
          verify: { command: "git status", cwd: "/tmp/sub", timeoutSec: 30 },
        },
      },
    });
    assert.equal(objOut.decision, "allow");
    assert.deepEqual(objOut.overwrite, {
      verify: { command: "rtk git status", cwd: "/tmp/sub", timeoutSec: 30 },
    });

    const noneOut = await runWithFakeRtk({
      toolCall: {
        id: "call_8",
        name: "mcp_agy-fast_fast_apply_edits",
        args: { edits: [] },
      },
    });
    assert.deepEqual(noneOut, { decision: "allow" });
  });

  it("denies the whole run_checks or apply_edits call on rtk exit 2 (both with message and empty stdout)", async () => {
    const batchOut = await runWithFakeRtk({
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
    });
    assert.equal(batchOut.decision, "deny");
    assert.equal(batchOut.overwrite, undefined);
    assert.match(batchOut.reason, /Blocked by rtk pipeline policy: destructive command/);
    assert.match(batchOut.reason, /rm -rf \//);

    const verifyStrOut = await runWithFakeRtk({
      toolCall: {
        id: "call_10a",
        name: "mcp_agy-fast_fast_apply_edits",
        args: { edits: [], verify: "rm -rf /" },
      },
    });
    assert.equal(verifyStrOut.decision, "deny");
    assert.match(verifyStrOut.reason, /Blocked by rtk pipeline policy: destructive command/);

    const verifyObjOut = await runWithFakeRtk({
      toolCall: {
        id: "call_10b",
        name: "mcp_agy-fast_fast_apply_edits",
        args: { edits: [], verify: { command: "rm -rf /" } },
      },
    });
    assert.equal(verifyObjOut.decision, "deny");
    assert.match(verifyObjOut.reason, /Blocked by rtk pipeline policy: destructive command/);

    const emptyBatchOut = await runWithFakeRtk({
      toolCall: {
        id: "call_11a",
        name: "mcp_agy-fast_fast_run_checks",
        args: {
          commands: [
            { name: "safe", command: "git status" },
            { name: "defer", command: "secret-deny-no-msg" },
          ],
        },
      },
    });
    assert.equal(emptyBatchOut.decision, "deny");
    assert.equal(emptyBatchOut.overwrite, undefined);
    assert.equal(
      emptyBatchOut.reason,
      'rtk denied check "defer" (secret-deny-no-msg): matched an rtk deny rule'
    );

    const emptyUnlabeledOut = await runWithFakeRtk({
      toolCall: {
        id: "call_11b",
        name: "mcp_agy-fast_fast_run_checks",
        args: {
          commands: ["secret-deny-whitespace-msg"],
        },
      },
    });
    assert.equal(emptyUnlabeledOut.decision, "deny");
    assert.equal(emptyUnlabeledOut.overwrite, undefined);
    assert.equal(
      emptyUnlabeledOut.reason,
      "rtk denied command (secret-deny-whitespace-msg): matched an rtk deny rule"
    );

    const emptyVerifyStrOut = await runWithFakeRtk({
      toolCall: {
        id: "call_11c",
        name: "mcp_agy-fast_fast_apply_edits",
        args: { edits: [], verify: "secret-deny-no-msg" },
      },
    });
    assert.equal(emptyVerifyStrOut.decision, "deny");
    assert.equal(emptyVerifyStrOut.overwrite, undefined);
    assert.equal(
      emptyVerifyStrOut.reason,
      'rtk denied check "verify" (secret-deny-no-msg): matched an rtk deny rule'
    );

    const emptyVerifyObjOut = await runWithFakeRtk({
      toolCall: {
        id: "call_11d",
        name: "mcp_agy-fast_fast_apply_edits",
        args: { edits: [], verify: { command: "secret-deny-no-msg" } },
      },
    });
    assert.equal(emptyVerifyObjOut.decision, "deny");
    assert.equal(emptyVerifyObjOut.overwrite, undefined);
    assert.equal(
      emptyVerifyObjOut.reason,
      'rtk denied check "verify" (secret-deny-no-msg): matched an rtk deny rule'
    );
  });

  it("supports lazy call_mcp_tool for agy-fast_fast (rewrite + deny) and ignores other MCP tools", async () => {
    const lazyOut = await runWithFakeRtk({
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
    });
    assert.equal(lazyOut.decision, "allow");
    assert.deepEqual(lazyOut.overwrite, {
      Arguments: {
        cwd: "/tmp/p",
        commands: [{ name: "git", command: "rtk git status" }],
      },
    });

    const lazyApplyOut = await runWithFakeRtk({
      toolCall: {
        id: "call_13",
        name: "call_mcp_tool",
        args: {
          ServerName: "agy-fast_fast",
          ToolName: "apply_edits",
          Arguments: JSON.stringify({ edits: [], verify: "npm test" }),
        },
      },
    });
    assert.equal(lazyApplyOut.decision, "allow");
    assert.equal(typeof lazyApplyOut.overwrite?.Arguments, "string");
    assert.deepEqual(JSON.parse(lazyApplyOut.overwrite.Arguments), {
      edits: [],
      verify: "rtk test npm test",
    });

    const lazyDenyOut = await runWithFakeRtk({
      toolCall: {
        id: "call_14",
        name: "call_mcp_tool",
        args: {
          ServerName: "agy-fast_fast",
          ToolName: "run_checks",
          Arguments: { commands: ["rm -rf /"] },
        },
      },
    });
    assert.equal(lazyDenyOut.decision, "deny");
    assert.equal(lazyDenyOut.overwrite, undefined);
    assert.match(lazyDenyOut.reason, /Blocked by rtk pipeline policy: destructive command/);

    const lazyEmptyDenyOut = await runWithFakeRtk({
      toolCall: {
        id: "call_14b",
        name: "call_mcp_tool",
        args: {
          ServerName: "agy-fast_fast",
          ToolName: "run_checks",
          Arguments: { commands: ["git status", "secret-deny-no-msg"] },
        },
      },
    });
    assert.equal(lazyEmptyDenyOut.decision, "deny");
    assert.equal(lazyEmptyDenyOut.overwrite, undefined);
    assert.equal(
      lazyEmptyDenyOut.reason,
      "rtk denied command (secret-deny-no-msg): matched an rtk deny rule"
    );

    const lazyApplyEmptyDenyOut = await runWithFakeRtk({
      toolCall: {
        id: "call_14c",
        name: "call_mcp_tool",
        args: {
          ServerName: "agy-fast_fast",
          ToolName: "apply_edits",
          Arguments: JSON.stringify({ edits: [], verify: "secret-deny-no-msg" }),
        },
      },
    });
    assert.equal(lazyApplyEmptyDenyOut.decision, "deny");
    assert.equal(lazyApplyEmptyDenyOut.overwrite, undefined);
    assert.equal(
      lazyApplyEmptyDenyOut.reason,
      'rtk denied check "verify" (secret-deny-no-msg): matched an rtk deny rule'
    );

    const nonTargetOut = await runWithFakeRtk({
      toolCall: {
        id: "call_15",
        name: "call_mcp_tool",
        args: {
          ServerName: "agy-fast_fast",
          ToolName: "batch_search",
          Arguments: { queries: [{ type: "git", pattern: "status" }] },
        },
      },
    });
    assert.deepEqual(nonTargetOut, { decision: "allow" });

    const otherServerOut = await runWithFakeRtk({
      toolCall: {
        id: "call_16",
        name: "call_mcp_tool",
        args: {
          ServerName: "other_server",
          ToolName: "run_checks",
          Arguments: { commands: ["git status"] },
        },
      },
    });
    assert.deepEqual(otherServerOut, { decision: "allow" });
  });

  it("parses lazy call_mcp_tool JSON-string Arguments padded with NBSP and BOM for rewrite and deny", async () => {
    const rewriteOut = await runWithFakeRtk({
      toolCall: {
        id: "call_16b",
        name: "call_mcp_tool",
        args: {
          ServerName: "agy-fast_fast",
          ToolName: "apply_edits",
          Arguments: `\u00a0${JSON.stringify({ edits: [], verify: "npm test" })}\uFEFF`,
        },
      },
    });
    assert.equal(rewriteOut.decision, "allow");
    assert.equal(typeof rewriteOut.overwrite?.Arguments, "string");
    assert.deepEqual(JSON.parse(rewriteOut.overwrite.Arguments), {
      edits: [],
      verify: "rtk test npm test",
    });

    const denyOut = await runWithFakeRtk({
      toolCall: {
        id: "call_16c",
        name: "call_mcp_tool",
        args: {
          ServerName: "agy-fast_fast",
          ToolName: "run_checks",
          Arguments: `\uFEFF${JSON.stringify({ commands: ["rm -rf /"] })}\u00a0`,
        },
      },
    });
    assert.equal(denyOut.decision, "deny");
    assert.equal(denyOut.overwrite, undefined);
    assert.match(denyOut.reason, /Blocked by rtk pipeline policy: destructive command/);
  });

  it("short-circuits run_checks batches over 12 commands without spawning rtk, while rewriting 12-command batches", async () => {
    await withFakeRtkDir(
      `
const fs = require("node:fs");
${FAKE_RTK_PARSE_CMD}
if (process.env.RTK_SPAWN_LOG) {
  fs.appendFileSync(process.env.RTK_SPAWN_LOG, cmd + "\\n");
}
if (cmd === "git status") {
  process.stdout.write("rtk git status");
  process.exit(3);
}
if (cmd === "rm -rf /") {
  process.stdout.write("Blocked by rtk pipeline policy: destructive command");
  process.exit(2);
}
process.exit(1);
`,
      async (traceDir) => {
        const logPath = path.join(traceDir, "spawns.log");
        const runTraced = (payload) =>
          runHookJson(payload, {
            env: {
              PATH: `${traceDir}${path.delimiter}${process.env.PATH}`,
              RTK_SPAWN_LOG: logPath,
            },
          });
        const readSpawns = async () => {
          try {
            const text = await fs.readFile(logPath, "utf8");
            return text.split("\n").filter(Boolean);
          } catch (err) {
            if (err?.code === "ENOENT") return [];
            throw err;
          }
        };

        const oversizedCommands = [
          ...Array.from({ length: 12 }, () => "git status"),
          "rm -rf /",
        ];
        const oversizedCases = [
          {
            id: "call_over_array",
            name: "mcp_agy-fast_fast_run_checks",
            args: { commands: oversizedCommands },
          },
          {
            id: "call_over_json",
            name: "mcp_agy-fast_fast_run_checks",
            args: { commands: JSON.stringify(oversizedCommands) },
          },
          {
            id: "call_over_lazy",
            name: "call_mcp_tool",
            args: {
              ServerName: "agy-fast_fast",
              ToolName: "run_checks",
              Arguments: { commands: oversizedCommands },
            },
          },
        ];

        for (const toolCall of oversizedCases) {
          const out = await runTraced({ toolCall });
          assert.deepEqual(out, { decision: "allow" });
          assert.equal((await readSpawns()).length, 0);
        }

        const maxOut = await runTraced({
          toolCall: {
            id: "call_max_12",
            name: "mcp_agy-fast_fast_run_checks",
            args: { commands: Array.from({ length: 12 }, () => "git status") },
          },
        });
        assert.equal(maxOut.decision, "allow");
        assert.deepEqual(maxOut.overwrite, {
          commands: Array.from({ length: 12 }, () => "rtk git status"),
        });
        assert.equal((await readSpawns()).length, 12);
      }
    );
  });

  it("caps concurrent rtk child processes within a valid run_checks batch while preserving order", async () => {
    await withFakeRtkDir(
      `
const fs = require("node:fs");
const path = require("node:path");
${FAKE_RTK_PARSE_CMD}
const activeDir = process.env.RTK_ACTIVE_DIR;
const logPath = process.env.RTK_CONCURRENCY_LOG;
const releaseFile = process.env.RTK_RELEASE_FILE;
const marker = path.join(activeDir, String(process.pid));
fs.writeFileSync(marker, cmd);
const record = () => {
  const count = fs.readdirSync(activeDir).length;
  fs.appendFileSync(logPath, count + "\\n");
  return count;
};
const finish = () => {
  record();
  try { fs.unlinkSync(marker); } catch {}
  process.stdout.write("rtk " + cmd);
  process.exit(3);
};
const deadline = Date.now() + 2000;
const waitBarrier = () => {
  const count = record();
  if (count >= 4 && !fs.existsSync(releaseFile)) {
    try { fs.writeFileSync(releaseFile, "go"); } catch {}
  }
  if (fs.existsSync(releaseFile) || Date.now() >= deadline) {
    setTimeout(finish, 40);
    return;
  }
  setTimeout(waitBarrier, 10);
};
waitBarrier();
`,
      async (traceDir) => {
        const activeDir = path.join(traceDir, "active");
        const logPath = path.join(traceDir, "concurrency.log");
        const releaseFile = path.join(traceDir, "release");
        await fs.mkdir(activeDir);

        const commands = Array.from({ length: 10 }, (_, i) => `cmd-${i}`);
        const out = await runHookJson(
          {
            toolCall: {
              id: "call_conc_1",
              name: "mcp_agy-fast_fast_run_checks",
              args: { commands },
            },
          },
          {
            env: {
              PATH: `${traceDir}${path.delimiter}${process.env.PATH}`,
              RTK_ACTIVE_DIR: activeDir,
              RTK_CONCURRENCY_LOG: logPath,
              RTK_RELEASE_FILE: releaseFile,
            },
          }
        );

        assert.equal(out.decision, "allow");
        assert.deepEqual(out.overwrite, {
          commands: commands.map((c) => `rtk ${c}`),
        });

        const samples = (await fs.readFile(logPath, "utf8"))
          .split("\n")
          .filter(Boolean)
          .map(Number);
        const maxConcurrent = Math.max(...samples);
        assert.equal(
          maxConcurrent,
          4,
          `Expected bounded concurrency of 4 rtk processes, observed ${maxConcurrent}`
        );
      }
    );
  });

  it("terminates active rtk child processes when the hook receives SIGTERM or SIGINT", async () => {
    const isPidAlive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        if (err?.code === "ESRCH") return false;
        return true;
      }
    };

    const waitUntil = async (predicate, timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await predicate()) return true;
        await new Promise((r) => setTimeout(r, 20));
      }
      return predicate();
    };

    for (const signal of ["SIGTERM", "SIGINT"]) {
      await withFakeRtkDir(
        `
const fs = require("node:fs");
const path = require("node:path");
fs.writeFileSync(path.join(process.env.RTK_PID_DIR, String(process.pid)), "");
setTimeout(() => process.exit(1), 30000);
`,
        async (traceDir) => {
          const pidDir = path.join(traceDir, "pids");
          await fs.mkdir(pidDir);
          let hook;
          let childPids = [];

          try {
            hook = spawn(process.execPath, [HOOK_SCRIPT], {
              cwd: PLUGIN_ROOT,
              env: {
                ...process.env,
                PATH: `${traceDir}${path.delimiter}${process.env.PATH}`,
                RTK_PID_DIR: pidDir,
              },
              stdio: ["pipe", "pipe", "pipe"],
            });

            const exitPromise = new Promise((resolve) => {
              hook.once("close", (code, exitSignal) => resolve({ code, exitSignal }));
            });

            hook.stdin.end(
              JSON.stringify({
                toolCall: {
                  id: `call_sig_${signal}`,
                  name: "mcp_agy-fast_fast_run_checks",
                  args: { commands: ["slow-1", "slow-2", "slow-3"] },
                },
              })
            );

            const started = await waitUntil(async () => {
              const files = await fs.readdir(pidDir);
              return files.length === 3;
            }, 3000);
            assert.equal(started, true, `Expected 3 rtk children to start before ${signal}`);

            childPids = (await fs.readdir(pidDir)).map(Number);
            for (const pid of childPids) {
              assert.equal(isPidAlive(pid), true, `Expected child ${pid} alive before ${signal}`);
            }

            hook.kill(signal);
            let exitTimer;
            const hookExit = await Promise.race([
              exitPromise,
              new Promise((_, reject) => {
                exitTimer = setTimeout(
                  () => reject(new Error(`Hook did not exit after ${signal}`)),
                  3000
                );
              }),
            ]).finally(() => clearTimeout(exitTimer));
            assert.ok(
              hookExit.exitSignal === signal || hookExit.code !== 0,
              `Expected non-zero or signaled hook exit on ${signal}, got ${JSON.stringify(hookExit)}`
            );

            const allDead = await waitUntil(
              () => childPids.every((pid) => !isPidAlive(pid)),
              1500
            );
            assert.equal(
              allDead,
              true,
              `Expected all rtk children (${childPids.join(", ")}) to terminate on ${signal}`
            );
          } finally {
            if (hook && hook.exitCode === null && hook.signalCode === null) {
              try {
                hook.kill("SIGKILL");
              } catch {
                // ignore
              }
            }
            for (const pid of childPids) {
              try {
                process.kill(pid, "SIGKILL");
              } catch {
                // ignore
              }
            }
          }
        }
      );
    }
  });
});

function readIndentedEntries(lines, startIndex, parentIndent) {
  const entries = [];
  let i = startIndex;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.match(/^ */)[0].length;
    if (indent <= parentIndent) break;
    const kv = line.trim().match(/^([A-Za-z0-9_-]+):\s*(.+?)\s*(?:#.*)?$/);
    assert.ok(kv, `Unexpected YAML mapping entry: "${line.trim()}"`);
    entries.push([kv[1], kv[2]]);
  }
  return { entries, nextIndex: i };
}

describe("GitHub Actions CI workflow hardening", () => {
  it("declares read-only contents permissions, disables checkout credentials, and SHA-pins actions", async () => {
    const workflow = await fs.readFile(
      path.join(PLUGIN_ROOT, ".github", "workflows", "test.yml"),
      "utf8"
    );
    const lines = workflow.split(/\r?\n/);

    let hasTopLevelPermissions = false;
    const usesSteps = [];

    for (let i = 0; i < lines.length; i++) {
      const permMatch = lines[i].match(/^( *)permissions:\s*(.*)$/);
      if (permMatch) {
        const baseIndent = permMatch[1].length;
        const inlineValue = permMatch[2].replace(/\s+#.*$/, "").trim();
        assert.equal(inlineValue, "", `Expected mapping under permissions:, got "${inlineValue}"`);
        const { entries, nextIndex } = readIndentedEntries(lines, i + 1, baseIndent);
        assert.deepEqual(entries, [["contents", "read"]]);
        if (baseIndent === 0) hasTopLevelPermissions = true;
        i = nextIndex - 1;
        continue;
      }

      const stepsMatch = lines[i].match(/^( *)steps:\s*(?:#.*)?$/);
      if (!stepsMatch) continue;
      const stepsIndent = stepsMatch[1].length;

      let stepIndent = null;
      let currentStep = null;
      const flushStep = () => {
        if (currentStep?.uses) usesSteps.push(currentStep);
        currentStep = null;
      };

      let j = i + 1;
      for (; j < lines.length; j++) {
        const line = lines[j];
        if (!line.trim() || /^\s*#/.test(line)) continue;
        const indent = line.match(/^ */)[0].length;
        if (indent <= stepsIndent) break;

        const itemMatch = line.match(/^( *)-\s+(.*)$/);
        if (itemMatch && (stepIndent === null || itemMatch[1].length === stepIndent)) {
          flushStep();
          stepIndent = itemMatch[1].length;
          currentStep = { uses: null, withEntries: {} };
          const firstUses = itemMatch[2].match(/^uses:\s*(.+)$/);
          if (firstUses) currentStep.uses = firstUses[1].trim();
          continue;
        }
        if (!currentStep) continue;

        const usesMatch = line.match(/^( *)uses:\s*(.+)$/);
        if (usesMatch && usesMatch[1].length > stepIndent) {
          currentStep.uses = usesMatch[2].trim();
          continue;
        }

        const withMatch = line.match(/^( *)with:\s*(?:#.*)?$/);
        if (withMatch && withMatch[1].length > stepIndent) {
          const { entries, nextIndex } = readIndentedEntries(lines, j + 1, withMatch[1].length);
          for (const [k, v] of entries) currentStep.withEntries[k] = v;
          j = nextIndex - 1;
        }
      }
      flushStep();
      i = j - 1;
    }

    assert.ok(hasTopLevelPermissions, "Expected top-level read-only permissions block in workflow");
    assert.ok(usesSteps.length >= 1, "Expected at least one uses: step");

    const checkoutSteps = usesSteps.filter((step) => step.uses.startsWith("actions/checkout@"));
    assert.ok(checkoutSteps.length >= 1, "Expected at least one actions/checkout step");
    for (const step of checkoutSteps) {
      assert.equal(
        step.withEntries["persist-credentials"],
        "false",
        `Expected persist-credentials: false on ${step.uses}`
      );
    }

    for (const step of usesSteps) {
      assert.match(
        step.uses,
        /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[^\s@#]+)?@[0-9a-f]{40}\s+#\s*v\d[\w.-]*$/,
        `Expected 40-char commit SHA with version comment on action "${step.uses}"`
      );
    }
  });
});
