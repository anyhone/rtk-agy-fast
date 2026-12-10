import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runHookJson } from "./helpers.mjs";

describe("rtk-agy-fast live integration with installed rtk", () => {
  it("rewrites mixed run_checks batch through real rtk while preserving bypass and non-rtk commands", async () => {
    const out = await runHookJson({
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
    const eagerOut = await runHookJson({
      hookEventName: "PreToolUse",
      toolCall: {
        id: "live_2",
        name: "mcp_agy-fast_fast_apply_edits",
        args: { edits: [], verify: "git status" },
      },
    });
    assert.equal(eagerOut.decision, "allow");
    assert.deepEqual(eagerOut.overwrite, { verify: "rtk git status" });

    const lazyOut = await runHookJson({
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
    assert.equal(lazyOut.decision, "allow");
    assert.deepEqual(lazyOut.overwrite, {
      Arguments: { commands: ["rtk git status", "echo hello"] },
    });
  });

  it("omits overwrite when real rtk finds nothing to rewrite", async () => {
    const out = await runHookJson({
      hookEventName: "PreToolUse",
      toolCall: {
        id: "live_4",
        name: "mcp_agy-fast_fast_run_checks",
        args: {
          commands: ["echo hello", "rtk bypass git status"],
        },
      },
    });

    assert.deepEqual(out, { decision: "allow" });
  });

  it("normalizes BOM-padded run_checks commands and NBSP/BOM-padded JSON-string commands through real rtk", async () => {
    const bomNativeOut = await runHookJson({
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

    assert.equal(bomNativeOut.decision, "allow");
    assert.deepEqual(bomNativeOut.overwrite, {
      commands: [
        "rtk git status",
        { name: "trailing-bom", command: "rtk git status" },
        { name: "plain-bom", command: "echo hello" },
      ],
    });

    const nbspJsonOut = await runHookJson({
      hookEventName: "PreToolUse",
      toolCall: {
        id: "live_6",
        name: "mcp_agy-fast_fast_run_checks",
        args: {
          commands: `\u00a0${JSON.stringify([{ name: "status", command: "\uFEFFgit status" }])}\uFEFF`,
        },
      },
    });

    assert.equal(nbspJsonOut.decision, "allow");
    assert.equal(typeof nbspJsonOut.overwrite?.commands, "string");
    assert.deepEqual(JSON.parse(nbspJsonOut.overwrite.commands), [
      { name: "status", command: "rtk git status" },
    ]);

    const lazyPaddedOut = await runHookJson({
      hookEventName: "PreToolUse",
      toolCall: {
        id: "live_7",
        name: "call_mcp_tool",
        args: {
          ServerName: "agy-fast_fast",
          ToolName: "apply_edits",
          Arguments: `\u00a0${JSON.stringify({ edits: [], verify: "git status" })}\uFEFF`,
        },
      },
    });
    assert.equal(lazyPaddedOut.decision, "allow");
    assert.equal(typeof lazyPaddedOut.overwrite?.Arguments, "string");
    assert.deepEqual(JSON.parse(lazyPaddedOut.overwrite.Arguments), {
      edits: [],
      verify: "rtk git status",
    });
  });
});
