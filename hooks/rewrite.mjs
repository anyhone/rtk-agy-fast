#!/usr/bin/env node
import { spawn } from "node:child_process";

const RTK_TIMEOUT_MS = 5000;
const MAX_RUN_CHECKS_COMMANDS = 12;
const MAX_CONCURRENT_RTK = 4;
const REWRITE_REASON = "Rewritten by rtk for token optimization.";

const activeChildren = new Set();
let shuttingDown = false;

function cleanupActiveChildren() {
  for (const child of activeChildren) {
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore kill failures
    }
  }
  activeChildren.clear();
}

function handleTerminationSignal(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  process.removeAllListeners("SIGTERM");
  process.removeAllListeners("SIGINT");
  cleanupActiveChildren();
  try {
    process.kill(process.pid, signal);
  } catch {
    process.exit(signal === "SIGINT" ? 130 : 143);
  }
}

process.once("SIGTERM", () => handleTerminationSignal("SIGTERM"));
process.once("SIGINT", () => handleTerminationSignal("SIGINT"));

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(""));
  });
}

function stripTrailingNewline(value) {
  return value.replace(/\r?\n$/, "");
}

function rewriteCommand(command) {
  if (shuttingDown) {
    return Promise.resolve({ kind: "unchanged", command });
  }

  return new Promise((resolve) => {
    let settled = false;
    let child;
    const done = (result) => {
      if (settled) return;
      settled = true;
      if (child) activeChildren.delete(child);
      resolve(result);
    };

    try {
      child = spawn("rtk", ["rewrite", "--", command], {
        shell: false,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      done({ kind: "unchanged", command });
      return;
    }

    activeChildren.add(child);

    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore kill failures
      }
      done({ kind: "unchanged", command });
    }, RTK_TIMEOUT_MS);

    child.on("error", () => {
      clearTimeout(timer);
      done({ kind: "unchanged", command });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 2) {
        const reason = stdout.trim();
        if (reason) {
          done({ kind: "deny", command, reason });
          return;
        }
        done({ kind: "unchanged", command });
        return;
      }
      if (code === 0 || code === 3) {
        const rewritten = stripTrailingNewline(stdout);
        if (rewritten && rewritten !== stripTrailingNewline(command)) {
          done({ kind: "rewritten", command: rewritten });
          return;
        }
      }
      done({ kind: "unchanged", command });
    });
  });
}

function formatDenyReason(command, reason, label) {
  const prefix = label
    ? `rtk denied check "${label}" (${command})`
    : `rtk denied command (${command})`;
  return `${prefix}: ${reason}`;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseCommandsContainer(raw) {
  if (Array.isArray(raw)) {
    return { items: raw, wasJsonString: false };
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw.trim());
      if (Array.isArray(parsed)) {
        return { items: parsed, wasJsonString: true };
      }
    } catch {
      return null;
    }
  }
  return null;
}

function extractCommandSpec(item) {
  if (typeof item === "string") {
    return {
      raw: item,
      label: "",
      wrap: (command) => command,
    };
  }
  if (isPlainObject(item) && typeof item.command === "string") {
    return {
      raw: item.command,
      label: typeof item.name === "string" ? item.name.trim() : "",
      wrap: (command) => ({ ...item, command }),
    };
  }
  return null;
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await mapper(items[index], index);
    }
  }

  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

async function handleRunChecks(args) {
  const container = parseCommandsContainer(args?.commands);
  if (
    !container ||
    container.items.length === 0 ||
    container.items.length > MAX_RUN_CHECKS_COMMANDS
  ) {
    return { decision: "allow" };
  }

  const results = await mapWithConcurrency(
    container.items,
    MAX_CONCURRENT_RTK,
    async (item) => {
      const spec = extractCommandSpec(item);
      const trimmed = spec?.raw.trim();
      if (!trimmed) {
        return { item, spec: null, res: { kind: "unchanged" }, nextCommand: null };
      }
      const res = await rewriteCommand(trimmed);
      const effective = res.kind === "rewritten" ? res.command : trimmed;
      return {
        item,
        spec,
        res,
        nextCommand: effective !== spec.raw ? effective : null,
      };
    }
  );

  for (const entry of results) {
    if (entry.res.kind === "deny") {
      return {
        decision: "deny",
        reason: formatDenyReason(entry.res.command, entry.res.reason, entry.spec?.label || ""),
      };
    }
  }

  let changed = false;
  const rewrittenCommands = results.map(({ item, spec, nextCommand }) => {
    if (nextCommand === null || !spec) return item;
    changed = true;
    return spec.wrap(nextCommand);
  });

  if (!changed) {
    return { decision: "allow" };
  }

  return {
    decision: "allow",
    reason: REWRITE_REASON,
    overwrite: {
      commands: container.wasJsonString
        ? JSON.stringify(rewrittenCommands)
        : rewrittenCommands,
    },
  };
}

async function handleApplyEdits(args) {
  const spec = extractCommandSpec(args?.verify);
  if (!spec || !spec.raw.trim()) {
    return { decision: "allow" };
  }

  const res = await rewriteCommand(spec.raw);
  if (res.kind === "deny") {
    return {
      decision: "deny",
      reason: formatDenyReason(res.command, res.reason, "verify"),
    };
  }
  if (res.kind === "rewritten") {
    return {
      decision: "allow",
      reason: REWRITE_REASON,
      overwrite: { verify: spec.wrap(res.command) },
    };
  }
  return { decision: "allow" };
}

const SERVER_NAME = "agy-fast_fast";

const TOOL_HANDLERS = {
  run_checks: handleRunChecks,
  apply_edits: handleApplyEdits,
};

const EAGER_TOOL_HANDLERS = Object.fromEntries(
  Object.entries(TOOL_HANDLERS).map(([tool, handler]) => [`mcp_${SERVER_NAME}_${tool}`, handler])
);

async function handleCallMcpTool(args) {
  if (!isPlainObject(args) || args.ServerName !== SERVER_NAME) {
    return { decision: "allow" };
  }

  const handler = Object.hasOwn(TOOL_HANDLERS, args.ToolName)
    ? TOOL_HANDLERS[args.ToolName]
    : null;
  if (!handler) {
    return { decision: "allow" };
  }

  let innerArgs = args.Arguments;
  let wasJsonString = false;
  if (typeof innerArgs === "string") {
    try {
      innerArgs = JSON.parse(innerArgs);
      wasJsonString = true;
    } catch {
      return { decision: "allow" };
    }
  }
  if (!isPlainObject(innerArgs)) {
    return { decision: "allow" };
  }

  const innerResult = await handler(innerArgs);
  if (innerResult.decision === "deny") {
    return innerResult;
  }
  if (!innerResult.overwrite) {
    return { decision: "allow" };
  }

  const mergedArguments = { ...innerArgs, ...innerResult.overwrite };
  return {
    decision: "allow",
    reason: innerResult.reason,
    overwrite: {
      Arguments: wasJsonString ? JSON.stringify(mergedArguments) : mergedArguments,
    },
  };
}

async function main() {
  const raw = await readStdin();
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write(JSON.stringify({ decision: "allow" }));
    return;
  }

  const toolName = payload?.toolCall?.name;
  const args = payload?.toolCall?.args;

  let response = { decision: "allow" };
  if (toolName === "call_mcp_tool") {
    response = await handleCallMcpTool(args);
  } else if (typeof toolName === "string" && Object.hasOwn(EAGER_TOOL_HANDLERS, toolName)) {
    response = await EAGER_TOOL_HANDLERS[toolName](args);
  }

  process.stdout.write(JSON.stringify(response));
}

main().catch(() => {
  process.stdout.write(JSON.stringify({ decision: "allow" }));
});
