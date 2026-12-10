import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { assertValidPreToolUseOutput, HOOK_SCRIPT, PLUGIN_ROOT, runHook } from "./helpers.mjs";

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
    runHook(payload, { env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH}` } });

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
    const res = await runWithFakeRtk({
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

  it("omits overwrite when no command changes (exit 1 or unpadded rtk bypass; trailing newline on apply_edits verify)", async () => {
    const res = await runWithFakeRtk({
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

    assert.equal(res.code, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assertValidPreToolUseOutput(out);
    assert.deepEqual(out, { decision: "allow" });

    const verifyNewlineRes = await runWithFakeRtk({
      hookEventName: "PreToolUse",
      toolCall: {
        id: "call_2b",
        name: "mcp_agy-fast_fast_apply_edits",
        args: { edits: [], verify: "rtk bypass git status\n" },
      },
    });
    assert.equal(verifyNewlineRes.code, 0, verifyNewlineRes.stderr);
    assert.deepEqual(JSON.parse(verifyNewlineRes.stdout), { decision: "allow" });
  });

  it("fails open on malformed stdin, unrelated tools, and missing rtk binary", async () => {
    const malformed = await runWithFakeRtk("{not valid json");
    assert.equal(malformed.code, 0);
    assert.deepEqual(JSON.parse(malformed.stdout), { decision: "allow" });

    const unrelated = await runWithFakeRtk({
      toolCall: { id: "call_3", name: "read_file", args: { Path: "/tmp/a" } },
    });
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
    const res = await runWithFakeRtk({
      toolCall: {
        id: "call_5",
        name: "mcp_agy-fast_fast_run_checks",
        args: {
          commands: JSON.stringify([{ name: "status", command: "git status" }]),
        },
      },
    });

    assert.equal(res.code, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assertValidPreToolUseOutput(out);
    assert.equal(out.decision, "allow");
    assert.equal(typeof out.overwrite?.commands, "string");
    assert.deepEqual(JSON.parse(out.overwrite.commands), [
      { name: "status", command: "rtk git status" },
    ]);
  });

  it("parses JSON-string commands padded with non-JSON ECMAScript whitespace (NBSP, BOM) for rewrite and deny", async () => {
    const nbspRewrite = await runWithFakeRtk({
      toolCall: {
        id: "call_5b",
        name: "mcp_agy-fast_fast_run_checks",
        args: {
          commands: `\u00a0${JSON.stringify([{ name: "status", command: "git status" }])}\uFEFF`,
        },
      },
    });

    assert.equal(nbspRewrite.code, 0, nbspRewrite.stderr);
    const rewriteOut = JSON.parse(nbspRewrite.stdout);
    assertValidPreToolUseOutput(rewriteOut);
    assert.equal(rewriteOut.decision, "allow");
    assert.equal(typeof rewriteOut.overwrite?.commands, "string");
    assert.deepEqual(JSON.parse(rewriteOut.overwrite.commands), [
      { name: "status", command: "rtk git status" },
    ]);

    const bomDeny = await runWithFakeRtk({
      toolCall: {
        id: "call_5c",
        name: "mcp_agy-fast_fast_run_checks",
        args: {
          commands: `\uFEFF${JSON.stringify([{ name: "danger", command: "rm -rf /" }])}\u00a0`,
        },
      },
    });

    assert.equal(bomDeny.code, 0, bomDeny.stderr);
    const denyOut = JSON.parse(bomDeny.stdout);
    assertValidPreToolUseOutput(denyOut);
    assert.equal(denyOut.decision, "deny");
    assert.equal(denyOut.overwrite, undefined);
    assert.match(denyOut.reason, /Blocked by rtk pipeline policy: destructive command/);
  });

  it("trims BOM and whitespace on run_checks commands before rtk evaluation (rewrite, deny, and normalize-only overwrite)", async () => {
    const bomRewrite = await runWithFakeRtk({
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

    assert.equal(bomRewrite.code, 0, bomRewrite.stderr);
    const rewriteOut = JSON.parse(bomRewrite.stdout);
    assertValidPreToolUseOutput(rewriteOut);
    assert.equal(rewriteOut.decision, "allow");
    assert.deepEqual(rewriteOut.overwrite, {
      commands: [
        "rtk git status",
        { name: "test", command: "rtk test npm test", timeoutSec: 20 },
        { name: "plain", command: "echo ok" },
      ],
    });

    const normalizeOnly = await runWithFakeRtk({
      toolCall: {
        id: "call_5e",
        name: "mcp_agy-fast_fast_run_checks",
        args: {
          commands: ["\uFEFFecho only-normalized"],
        },
      },
    });

    assert.equal(normalizeOnly.code, 0, normalizeOnly.stderr);
    const normOut = JSON.parse(normalizeOnly.stdout);
    assertValidPreToolUseOutput(normOut);
    assert.equal(normOut.decision, "allow");
    assert.deepEqual(normOut.overwrite, {
      commands: ["echo only-normalized"],
    });

    const bomDeny = await runWithFakeRtk({
      toolCall: {
        id: "call_5f",
        name: "mcp_agy-fast_fast_run_checks",
        args: {
          commands: [{ name: "danger", command: "\uFEFFrm -rf /" }],
        },
      },
    });

    assert.equal(bomDeny.code, 0, bomDeny.stderr);
    const denyOut = JSON.parse(bomDeny.stdout);
    assertValidPreToolUseOutput(denyOut);
    assert.equal(denyOut.decision, "deny");
    assert.equal(denyOut.overwrite, undefined);
    assert.match(denyOut.reason, /Blocked by rtk pipeline policy: destructive command/);
  });

  it("rewrites apply_edits verify for string and object shapes and ignores absent verify", async () => {
    const strRes = await runWithFakeRtk({
      toolCall: {
        id: "call_6",
        name: "mcp_agy-fast_fast_apply_edits",
        args: { edits: [], verify: "npm test" },
      },
    });
    assert.equal(strRes.code, 0, strRes.stderr);
    const strOut = JSON.parse(strRes.stdout);
    assertValidPreToolUseOutput(strOut);
    assert.equal(strOut.decision, "allow");
    assert.deepEqual(strOut.overwrite, { verify: "rtk test npm test" });

    const objRes = await runWithFakeRtk({
      toolCall: {
        id: "call_7",
        name: "mcp_agy-fast_fast_apply_edits",
        args: {
          edits: [],
          verify: { command: "git status", cwd: "/tmp/sub", timeoutSec: 30 },
        },
      },
    });
    assert.equal(objRes.code, 0, objRes.stderr);
    const objOut = JSON.parse(objRes.stdout);
    assertValidPreToolUseOutput(objOut);
    assert.equal(objOut.decision, "allow");
    assert.deepEqual(objOut.overwrite, {
      verify: { command: "rtk git status", cwd: "/tmp/sub", timeoutSec: 30 },
    });

    const noneRes = await runWithFakeRtk({
      toolCall: {
        id: "call_8",
        name: "mcp_agy-fast_fast_apply_edits",
        args: { edits: [] },
      },
    });
    assert.equal(noneRes.code, 0, noneRes.stderr);
    assert.deepEqual(JSON.parse(noneRes.stdout), { decision: "allow" });
  });

  it("denies the whole run_checks or apply_edits call on rtk exit 2 with message, and passes through on empty exit 2", async () => {
    const batchDeny = await runWithFakeRtk({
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
    assert.equal(batchDeny.code, 0, batchDeny.stderr);
    const batchOut = JSON.parse(batchDeny.stdout);
    assertValidPreToolUseOutput(batchOut);
    assert.equal(batchOut.decision, "deny");
    assert.equal(batchOut.overwrite, undefined);
    assert.match(batchOut.reason, /Blocked by rtk pipeline policy: destructive command/);
    assert.match(batchOut.reason, /rm -rf \//);

    const verifyStrDeny = await runWithFakeRtk({
      toolCall: {
        id: "call_10a",
        name: "mcp_agy-fast_fast_apply_edits",
        args: { edits: [], verify: "rm -rf /" },
      },
    });
    assert.equal(verifyStrDeny.code, 0, verifyStrDeny.stderr);
    const verifyStrOut = JSON.parse(verifyStrDeny.stdout);
    assertValidPreToolUseOutput(verifyStrOut);
    assert.equal(verifyStrOut.decision, "deny");
    assert.match(verifyStrOut.reason, /Blocked by rtk pipeline policy: destructive command/);

    const verifyObjDeny = await runWithFakeRtk({
      toolCall: {
        id: "call_10b",
        name: "mcp_agy-fast_fast_apply_edits",
        args: { edits: [], verify: { command: "rm -rf /" } },
      },
    });
    assert.equal(verifyObjDeny.code, 0, verifyObjDeny.stderr);
    const verifyObjOut = JSON.parse(verifyObjDeny.stdout);
    assertValidPreToolUseOutput(verifyObjOut);
    assert.equal(verifyObjOut.decision, "deny");
    assert.match(verifyObjOut.reason, /Blocked by rtk pipeline policy: destructive command/);

    const emptyDeny = await runWithFakeRtk({
      toolCall: {
        id: "call_11",
        name: "mcp_agy-fast_fast_run_checks",
        args: {
          commands: [{ name: "defer", command: "secret-deny-no-msg" }],
        },
      },
    });
    assert.equal(emptyDeny.code, 0, emptyDeny.stderr);
    assert.deepEqual(JSON.parse(emptyDeny.stdout), { decision: "allow" });
  });

  it("supports lazy call_mcp_tool for agy-fast_fast (rewrite + deny) and ignores other MCP tools", async () => {
    const lazyRunChecks = await runWithFakeRtk({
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

    const lazyApplyStringArgs = await runWithFakeRtk({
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
    assert.equal(lazyApplyStringArgs.code, 0, lazyApplyStringArgs.stderr);
    const lazyApplyOut = JSON.parse(lazyApplyStringArgs.stdout);
    assertValidPreToolUseOutput(lazyApplyOut);
    assert.equal(lazyApplyOut.decision, "allow");
    assert.equal(typeof lazyApplyOut.overwrite?.Arguments, "string");
    assert.deepEqual(JSON.parse(lazyApplyOut.overwrite.Arguments), {
      edits: [],
      verify: "rtk test npm test",
    });

    const lazyDeny = await runWithFakeRtk({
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
    assert.equal(lazyDeny.code, 0, lazyDeny.stderr);
    const lazyDenyOut = JSON.parse(lazyDeny.stdout);
    assertValidPreToolUseOutput(lazyDenyOut);
    assert.equal(lazyDenyOut.decision, "deny");
    assert.match(lazyDenyOut.reason, /Blocked by rtk pipeline policy: destructive command/);

    const nonTargetTool = await runWithFakeRtk({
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
    assert.equal(nonTargetTool.code, 0);
    assert.deepEqual(JSON.parse(nonTargetTool.stdout), { decision: "allow" });

    const otherServer = await runWithFakeRtk({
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
    assert.equal(otherServer.code, 0);
    assert.deepEqual(JSON.parse(otherServer.stdout), { decision: "allow" });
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
          runHook(payload, {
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
          const res = await runTraced({ toolCall });
          assert.equal(res.code, 0, res.stderr);
          const out = JSON.parse(res.stdout);
          assertValidPreToolUseOutput(out);
          assert.deepEqual(out, { decision: "allow" });
          assert.equal((await readSpawns()).length, 0);
        }

        const maxValid = await runTraced({
          toolCall: {
            id: "call_max_12",
            name: "mcp_agy-fast_fast_run_checks",
            args: { commands: Array.from({ length: 12 }, () => "git status") },
          },
        });
        assert.equal(maxValid.code, 0, maxValid.stderr);
        const maxOut = JSON.parse(maxValid.stdout);
        assertValidPreToolUseOutput(maxOut);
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
        const res = await runHook(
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

        assert.equal(res.code, 0, res.stderr);
        const out = JSON.parse(res.stdout);
        assertValidPreToolUseOutput(out);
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
