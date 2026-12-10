import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const HOOK_SCRIPT = path.join(PLUGIN_ROOT, "hooks", "rewrite.mjs");

const ALLOWED_PRE_TOOL_USE_KEYS = new Set([
  "decision",
  "reason",
  "permissionOverrides",
  "overwrite",
]);

export function runHook(payload, { env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK_SCRIPT], {
      cwd: PLUGIN_ROOT,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
    const input = typeof payload === "string" ? payload : JSON.stringify(payload);
    child.stdin.end(input);
  });
}

export function assertValidPreToolUseOutput(obj) {
  assert.equal(typeof obj, "object");
  assert.notEqual(obj, null);
  for (const key of Object.keys(obj)) {
    assert.ok(
      ALLOWED_PRE_TOOL_USE_KEYS.has(key),
      `Unexpected PreToolUse key "${key}" (protojson rejects unknown keys)`
    );
  }
  assert.ok(["allow", "deny", "ask", "force_ask"].includes(obj.decision));
}

export async function runHookJson(payload, options) {
  const res = await runHook(payload, options);
  assert.equal(res.code, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assertValidPreToolUseOutput(out);
  return out;
}
