import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertValidPreToolUseOutput, runHook } from "./helpers.mjs";

describe("rtk-agy-fast live integration with installed rtk", () => {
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

  it("normalizes BOM-padded run_checks commands and NBSP/BOM-padded JSON-string commands through real rtk", async () => {
    const bomNative = await runHook({
      hookEventName: "PreToolUse",
      toolCall: {
        id: "live_5",
        name: "mcp_agy-fast_fast_run_checks",
        args: {
          commands: [
            "\uFEFFgit status",
            { name: "trailing-bom", command: "git status\uFEFF" },
            { name: "plain-bom", command: "\uFEFFecho hello" },
          ],
        },
      },
    });

    assert.equal(bomNative.code, 0, bomNative.stderr);
    const bomNativeOut = JSON.parse(bomNative.stdout);
    assertValidPreToolUseOutput(bomNativeOut);
    assert.equal(bomNativeOut.decision, "allow");
    assert.deepEqual(bomNativeOut.overwrite, {
      commands: [
        "rtk git status",
        { name: "trailing-bom", command: "rtk git status" },
        { name: "plain-bom", command: "echo hello" },
      ],
    });

    const nbspJson = await runHook({
      hookEventName: "PreToolUse",
      toolCall: {
        id: "live_6",
        name: "mcp_agy-fast_fast_run_checks",
        args: {
          commands: `\u00a0${JSON.stringify([{ name: "status", command: "\uFEFFgit status" }])}\uFEFF`,
        },
      },
    });

    assert.equal(nbspJson.code, 0, nbspJson.stderr);
    const nbspJsonOut = JSON.parse(nbspJson.stdout);
    assertValidPreToolUseOutput(nbspJsonOut);
    assert.equal(nbspJsonOut.decision, "allow");
    assert.equal(typeof nbspJsonOut.overwrite?.commands, "string");
    assert.deepEqual(JSON.parse(nbspJsonOut.overwrite.commands), [
      { name: "status", command: "rtk git status" },
    ]);
  });
});
