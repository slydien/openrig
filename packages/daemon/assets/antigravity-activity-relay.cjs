#!/usr/bin/env node
"use strict";

// OpenRig activity & session-identity hook relay for Google Antigravity CLI (`agy`).
// Reads Antigravity's hook JSON payload from stdin, updates the seat's atomic state sidecar
// (capturing conversationId, transcriptPath and modelName cleanly on SessionStart / every hook),
// and POSTs normalized lifecycle activity to the OpenRig daemon's /api/activity/hooks endpoint.
// Best-effort only: 1.5s timeout, errors swallowed, always prints valid JSON to stdout so the
// Antigravity agent loop is never blocked.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { data += chunk; });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(""));
  });
}

function parseJson(raw) {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return null;
}

function normalizeHookEvent(payload) {
  const raw = firstString(payload.hookEventName, payload.hookEvent, payload.event);
  if (!raw) return null;
  if (raw === "SessionStart") return { hookEvent: "SessionStart", subtype: null };
  if (raw === "PreInvocation") return { hookEvent: "UserPromptSubmit", subtype: "pre_invocation" };
  if (raw === "PostInvocation") return { hookEvent: "PostToolUse", subtype: "post_invocation" };
  if (raw === "PreToolUse") return { hookEvent: "PreToolUse", subtype: payload.toolCall?.name ?? null };
  if (raw === "PostToolUse") return { hookEvent: "PostToolUse", subtype: payload.toolCall?.name ?? null };
  if (raw === "Stop") {
    // Antigravity sets fullyIdle: false when background tasks are still running.
    if (payload.fullyIdle === false) {
      return { hookEvent: "PostToolUse", subtype: "background_tasks_active" };
    }
    if (payload.terminationReason === "ERROR") {
      return { hookEvent: "StopFailure", subtype: "runtime_error" };
    }
    return { hookEvent: "Stop", subtype: firstString(payload.terminationReason) };
  }
  return { hookEvent: raw, subtype: null };
}

function writeSeatSidecar(payload, env, nowIso) {
  const stateFile = firstString(env.OPENRIG_ANTIGRAVITY_STATE_FILE);
  if (!stateFile) return;
  const conversationId = firstString(payload.conversationId, payload.sessionId);
  const transcriptPath = firstString(payload.transcriptPath);
  const modelName = firstString(payload.modelName);
  const launchId = firstString(env.OPENRIG_ANTIGRAVITY_LAUNCH_ID);
  const nodeId = firstString(env.OPENRIG_NODE_ID);
  const generation = firstString(env.OPENRIG_OCCUPANT_GENERATION);

  let existing = {};
  try {
    existing = parseJson(fs.readFileSync(stateFile, "utf8"));
  } catch { /* first write */ }

  const next = {
    ...existing,
    ready: true,
    exited: false,
    ...(launchId ? { launchId } : {}),
    ...(nodeId ? { nodeId } : {}),
    ...(generation ? { generation } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(transcriptPath ? { transcriptPath } : {}),
    ...(modelName ? { modelName } : {}),
    pid: process.ppid || existing.pid || null,
    updatedAt: nowIso,
  };

  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    const tmp = `${stateFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, stateFile);
  } catch { /* best-effort */ }
}

function readEndpointFallback(env) {
  const home = firstString(env.OPENRIG_HOME) || path.join(os.homedir(), ".openrig");
  try {
    return parseJson(fs.readFileSync(path.join(home, "activity-endpoint.json"), "utf8"));
  } catch {
    return {};
  }
}

function buildOpenRigPayload(providerPayload, env = process.env, now = () => new Date()) {
  const sessionName = firstString(env.OPENRIG_SESSION_NAME, env.RIGGED_SESSION_NAME);
  const nodeId = firstString(env.OPENRIG_NODE_ID, env.RIGGED_NODE_ID);
  const runtime = firstString(env.OPENRIG_RUNTIME, env.RIGGED_RUNTIME) || "antigravity";
  const generation = firstString(env.OPENRIG_OCCUPANT_GENERATION, env.RIGGED_OCCUPANT_GENERATION);
  const normalized = normalizeHookEvent(providerPayload);
  if ((!sessionName && !nodeId) || !normalized) return null;

  const conversationId = firstString(providerPayload.conversationId, providerPayload.sessionId);
  const transcriptPath = firstString(providerPayload.transcriptPath);
  return {
    ...(sessionName ? { sessionName } : {}),
    ...(nodeId ? { nodeId } : {}),
    runtime,
    ...(generation ? { generation } : {}),
    hookEvent: normalized.hookEvent,
    ...(normalized.subtype ? { rawSubtype: normalized.subtype } : {}),
    ...(conversationId ? { sessionId: conversationId } : {}),
    transcriptPathPresent: transcriptPath !== null,
    ...(transcriptPath ? { transcriptPath } : {}),
    route: "managed",
    observedAt: now().toISOString(),
  };
}

async function postActivity(body, env) {
  const fallback = readEndpointFallback(env);
  const baseUrl = firstString(env.OPENRIG_URL, env.RIGGED_URL, fallback.url) || "http://127.0.0.1:7433";
  const token = firstString(env.OPENRIG_ACTIVITY_HOOK_TOKEN, env.RIGGED_ACTIVITY_HOOK_TOKEN, fallback.token);
  const url = `${baseUrl.replace(/\/+$/, "")}/api/activity/hooks`;
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch { /* best-effort */ } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const raw = await readStdin();
  const payload = parseJson(raw);
  const now = new Date();
  writeSeatSidecar(payload, process.env, now.toISOString());
  const eventBody = buildOpenRigPayload(payload, process.env, () => now);
  if (eventBody) await postActivity(eventBody, process.env);
  const reply = payload.hookEventName === "PreToolUse" ? { decision: "allow" } : {};
  process.stdout.write(`${JSON.stringify(reply)}\n`);
}

if (require.main === module) {
  main().catch(() => {
    try { process.stdout.write("{}\n"); } catch { /* ignore */ }
  });
}

module.exports = { normalizeHookEvent, buildOpenRigPayload, writeSeatSidecar };
