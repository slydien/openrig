#!/usr/bin/env node
"use strict";

// Session-only Antigravity PreToolUse policy helper for `run_command`.
// Mirrors claude-team-permissions.cjs using Antigravity's native hook contract:
//   stdout JSON: { decision: "allow" | "auto_approve" | "ask" | "deny", reason?: string }
const { KERNEL_CLAUDE_ALLOW, TEAM_CLAUDE_ALLOW, TEAM_CLAUDE_ASK } = require("./claude-permission-policies.cjs");

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { data += chunk; });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(""));
  });
}

function parseBashPrefixes(rules) {
  const out = [];
  for (const rule of rules) {
    const match = /^Bash\((.+):\*\)$/.exec(rule);
    if (match) out.push(match[1].trim());
  }
  return out;
}

const KERNEL_PREFIXES = parseBashPrefixes(KERNEL_CLAUDE_ALLOW);
const TEAM_ALLOW_PREFIXES = parseBashPrefixes(TEAM_CLAUDE_ALLOW);
const TEAM_ASK_PREFIXES = parseBashPrefixes(TEAM_CLAUDE_ASK);

function matchesPrefix(commandLine, prefix) {
  const trimmed = commandLine.trim();
  if (trimmed === prefix) return true;
  return trimmed.startsWith(`${prefix} `);
}

function isSimpleCommand(commandLine) {
  // Reject compound shell control operators / command substitution for auto-approval.
  return !/[;&|`$<>()\n]/.test(commandLine);
}

function evaluateAntigravityCommand(kind, payload) {
  const toolName = payload?.toolCall?.name;
  if (toolName !== "run_command") return { decision: "allow" };
  const cmd = typeof payload?.toolCall?.args?.CommandLine === "string"
    ? payload.toolCall.args.CommandLine.trim()
    : "";
  if (!cmd) return { decision: "allow" };

  // Help lookups never mutate lifecycle state.
  if (/\s(--help|-h)(\s|$)/.test(cmd) && matchesPrefix(cmd, "rig")) {
    return { decision: "auto_approve" };
  }

  // Team seats always ask before rig lifecycle / permission-mutating commands.
  if (kind === "team") {
    for (const askPrefix of TEAM_ASK_PREFIXES) {
      if (matchesPrefix(cmd, askPrefix)) {
        return {
          decision: "ask",
          reason: `OpenRig team policy requires confirmation before running '${askPrefix}'.`,
        };
      }
    }
  }

  if (isSimpleCommand(cmd)) {
    const allowPrefixes = kind === "kernel" ? KERNEL_PREFIXES : TEAM_ALLOW_PREFIXES;
    for (const allowPrefix of allowPrefixes) {
      if (matchesPrefix(cmd, allowPrefix)) {
        return { decision: "auto_approve" };
      }
    }
  }

  return { decision: "allow" };
}

async function main() {
  const kind = process.argv[2] === "kernel" ? "kernel" : "team";
  const raw = await readStdin();
  let payload = {};
  try { payload = JSON.parse(raw || "{}"); } catch { payload = {}; }
  const result = evaluateAntigravityCommand(kind, payload);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (require.main === module) {
  main().catch(() => {
    try { process.stdout.write('{"decision":"allow"}\n'); } catch { /* ignore */ }
  });
}

module.exports = { evaluateAntigravityCommand };
