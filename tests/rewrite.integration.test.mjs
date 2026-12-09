import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { assertValidPreToolUseOutput, PLUGIN_ROOT, runHook } from "./helpers.mjs";

describe("rtk-agy-fast live integration with installed rtk", () => {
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

  it("rewrites mixed run_checks batch through real rtk while preserving bypass and non-rtk commands", async () => {
    const res = await runHook({
      hookEventName: "PreToolUse",
      toolCall: {
        id: "live_1",
        name: "mcp_agy-fast_fast_run_checks",
        args: {
          commands: [
            { name: "status", command: "git status" },
            { name: "echo", command: "echo hello" },
            { name: "bypass", command: "rtk bypass git status" },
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
        { name: "status", command: "rtk git status" },
        { name: "echo", command: "echo hello" },
        { name: "bypass", command: "rtk bypass git status" },
      ],
    });
  });

  it("rewrites apply_edits verify and lazy call_mcp_tool through real rtk", async () => {
    const eagerRes = await runHook({
      hookEventName: "PreToolUse",
      toolCall: {
        id: "live_2",
        name: "mcp_agy-fast_fast_apply_edits",
        args: { edits: [], verify: "git status" },
      },
    });
    assert.equal(eagerRes.code, 0, eagerRes.stderr);
    const eagerOut = JSON.parse(eagerRes.stdout);
    assertValidPreToolUseOutput(eagerOut);
    assert.equal(eagerOut.decision, "allow");
    assert.deepEqual(eagerOut.overwrite, { verify: "rtk git status" });

    const lazyRes = await runHook({
      hookEventName: "PreToolUse",
      toolCall: {
        id: "live_3",
        name: "call_mcp_tool",
        args: {
          ServerName: "agy-fast_fast",
          ToolName: "run_checks",
          Arguments: { commands: ["git status", "echo hello"] },
        },
      },
    });
    assert.equal(lazyRes.code, 0, lazyRes.stderr);
    const lazyOut = JSON.parse(lazyRes.stdout);
    assertValidPreToolUseOutput(lazyOut);
    assert.equal(lazyOut.decision, "allow");
    assert.deepEqual(lazyOut.overwrite, {
      Arguments: { commands: ["rtk git status", "echo hello"] },
    });
  });

  it("omits overwrite when real rtk finds nothing to rewrite", async () => {
    const res = await runHook({
      hookEventName: "PreToolUse",
      toolCall: {
        id: "live_4",
        name: "mcp_agy-fast_fast_run_checks",
        args: {
          commands: ["echo hello", "rtk bypass git status"],
        },
      },
    });

    assert.equal(res.code, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assertValidPreToolUseOutput(out);
    assert.deepEqual(out, { decision: "allow" });
  });
});
