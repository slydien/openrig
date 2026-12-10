#!/usr/bin/env node
// OpenRig Claude Status Line Context Collector
// Reads Claude status line JSON from stdin, extracts context window data,
// and writes atomically to a sidecar file. It also prints one short line for
// Claude's status bar: the subscription quotas and context use, for example
// `5h 53% (13:00) · wk 45% (Dec 15) · ctx 34%`.
//
// Usage: node claude-statusline-context.js [<context-output-path-or-dir> [provider-usage-dir]]
// With no arguments it only prints the line: a person's own Claude sessions, and
// Antigravity (`agy`), whose status line input carries a `quota` map instead of
// `rate_limits`, for example `gem 5h off · wk 100% (Dec 15) │ 3p 5h 0% · wk 0% · ctx 0%`.

const fs = require("fs");
const path = require("path");
const { randomUUID } = require("node:crypto");

const outputTarget = process.argv[2];
const providerUsageTarget = process.argv[3];

function logFailure(message, error) {
  const suffix = error && error.message ? `: ${error.message}` : "";
  console.error(`[openrig][collector] ${message}${suffix}`);
}

let input = "";
process.stdin.setEncoding("utf-8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  try {
    const raw = JSON.parse(input);
    printStatusLine(raw);
    if (!outputTarget) return; // No output path: print only.
    const contextWindow = raw.context_window;
    if (!contextWindow) {
      logFailure("missing context_window in Claude status line payload");
      process.exit(0);
    }

    const sample = {
      context_window: {
        context_window_size: contextWindow.context_window_size ?? null,
        used_percentage: contextWindow.used_percentage ?? null,
        remaining_percentage: contextWindow.remaining_percentage ?? null,
        total_input_tokens: contextWindow.total_input_tokens ?? null,
        total_output_tokens: contextWindow.total_output_tokens ?? null,
        current_usage: contextWindow.current_usage ?? null,
      },
      // What `used_percentage` is measured against depends on the Claude Code version, so the daemon needs it.
      claude_version: typeof raw.version === "string" ? raw.version : null,
      // Capture the session environment, never the daemon's environment. This reads no
      // settings files and guesses no runtime default.
      configured_budget_tokens: configuredBudgetTokens(contextWindow.context_window_size),
      session_id: raw.session_id ?? null,
      // Managed samples belong to the seat; Claude's session_name is a conversation title.
      session_name: process.env.OPENRIG_SESSION_NAME || (raw.session_name ?? null),
      occupant_generation: process.env.OPENRIG_OCCUPANT_GENERATION || process.env.RIGGED_OCCUPANT_GENERATION || null,
      transcript_path: raw.transcript_path ?? null,
      // Claude's own client-side cost estimate for this session (cumulative; not an invoice).
      cost: raw.cost && typeof raw.cost.total_cost_usd === "number" ? { total_cost_usd: raw.cost.total_cost_usd } : null,
      sampled_at: new Date().toISOString(),
    };

    const outputPath = resolveOutputPath(outputTarget, raw);
    if (!outputPath) {
      logFailure("could not resolve output path from Claude status line payload");
      process.exit(0);
    }

    if (process.argv[4] === "--throttle" && process.argv[5] === raw.session_name && raw.session_id) {
      const interval = Number(process.argv[6]);
      if (Number.isInteger(interval) && interval >= 1 && interval <= 120 && withinInterval(outputPath, sample, interval)) return;
    }
    writeJsonAtomic(outputPath, sample);

    if (providerUsageTarget) {
      const providerUsagePath = resolveOutputPath(providerUsageTarget, raw);
      if (!providerUsagePath) {
        logFailure("could not resolve provider_usage output path from Claude status line payload");
        process.exit(0);
      }
      const rateLimits = normalizeRateLimits(raw.rate_limits);
      const providerUsage = {
        seatSession: process.env.OPENRIG_SESSION_NAME || raw.session_name || raw.session_id,
        asOf: new Date().toISOString(),
        ...(rateLimits ? { accountKind: "subscription", rateLimits } : {}),
      };
      writeJsonAtomic(providerUsagePath, providerUsage);
    }
  } catch (error) {
    logFailure("failed to collect Claude context status line", error);
    process.exit(0);
  }
});

// The status bar line. Printing never stops collection: a failure here prints nothing.
function printStatusLine(raw) {
  try {
    const line = formatStatusLine(raw, new Date());
    if (line) process.stdout.write(line + "\n");
  } catch {
    // Keep collecting.
  }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatStatusLine(raw, now) {
  if (raw && raw.quota && typeof raw.quota === "object" && !Array.isArray(raw.quota)) return formatAgyStatusLine(raw, now);
  const parts = [];
  // Read here rather than through normalizeRateLimits, which drops a window without a reset time: the bar still shows
  // its percent.
  const limits = raw && raw.rate_limits && typeof raw.rate_limits === "object" ? raw.rate_limits : {};
  const windows = [["five_hour", "5h"], ["seven_day", "wk"]];
  for (const [key, label] of windows) {
    const window = limits[key];
    if (!window || typeof window !== "object" || typeof window.used_percentage !== "number"
      || !Number.isFinite(window.used_percentage)) continue;
    const reset = typeof window.resets_at === "number" ? new Date(window.resets_at * 1000) : new Date(window.resets_at);
    let when = "";
    if (window.resets_at != null && !Number.isNaN(reset.getTime()) && reset.getTime() > now.getTime()) {
      const sameDay = reset.toDateString() === now.toDateString();
      when = key === "five_hour" || sameDay
        ? ` (${pad(reset.getHours())}:${pad(reset.getMinutes())})`
        : ` (${MONTHS[reset.getMonth()]} ${reset.getDate()})`;
    }
    parts.push(`${label} ${percent(window.used_percentage)}%${when}`);
  }
  const ctx = raw && raw.context_window && raw.context_window.used_percentage;
  if (typeof ctx === "number" && Number.isFinite(ctx)) parts.push(`ctx ${percent(ctx)}%`);
  return parts.join(" · ");
}

// Antigravity: `quota` maps bucket names such as `gemini-5h`, `gemini-weekly`, `3p-5h` (Claude and GPT models) and
// `3p-weekly` to { remaining_fraction, reset_time?, disabled? }. Shown as used percent, like Claude's line. A bucket
// name this doesn't know is kept, under its own name, so a new quota agy adds still shows.
function formatAgyStatusLine(raw, now) {
  const groups = new Map();
  for (const [name, bucket] of Object.entries(raw.quota)) {
    if (!bucket || typeof bucket !== "object") continue;
    const match = /^(.*)-(5h|weekly)$/.exec(name);
    const group = match ? (match[1] === "gemini" ? "gem" : match[1]) : name;
    const window = match ? (match[2] === "weekly" ? "wk" : "5h") : "";
    let text;
    if (bucket.disabled === true) text = "off";
    else if (typeof bucket.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)) {
      text = `${percent((1 - bucket.remaining_fraction) * 100)}%`;
      const reset = new Date(bucket.reset_time);
      if (typeof bucket.reset_time === "string" && !Number.isNaN(reset.getTime()) && reset.getTime() > now.getTime()) {
        text += window === "5h" || reset.toDateString() === now.toDateString()
          ? ` (${pad(reset.getHours())}:${pad(reset.getMinutes())})`
          : ` (${MONTHS[reset.getMonth()]} ${reset.getDate()})`;
      }
    } else continue;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push({ window, text });
  }
  const order = { "5h": 0, wk: 1, "": 2 };
  const parts = [...groups.entries()]
    .sort(([a], [b]) => (a === "gem" ? -1 : b === "gem" ? 1 : a.localeCompare(b)))
    .map(([group, windows]) => group + " " + windows
      .sort((a, b) => order[a.window] - order[b.window])
      .map((w) => (w.window ? `${w.window} ${w.text}` : w.text)).join(" · "));
  let line = parts.join(" │ ");
  const ctx = raw.context_window && raw.context_window.used_percentage;
  if (typeof ctx === "number" && Number.isFinite(ctx)) line += (line ? " · " : "") + `ctx ${percent(ctx)}%`;
  return line;
}

// A whole percent from 0 to 100, whatever the input says.
function percent(value) { return Math.min(100, Math.max(0, Math.round(value))); }

function pad(n) { return String(n).padStart(2, "0"); }

// Native launches compare the last committed reading directly. A skipped update leaves its timestamp intact.
function withinInterval(outputPath, sample, seconds) {
  let previous;
  try { previous = JSON.parse(fs.readFileSync(outputPath, "utf8")); }
  catch { return false; }
  const before = previous?.context_window?.used_percentage;
  const after = sample.context_window.used_percentage;
  const age = Date.now() - Date.parse(previous?.sampled_at);
  return previous?.session_id === sample.session_id && previous.occupant_generation === sample.occupant_generation
    && Number.isFinite(before) && Number.isFinite(after) && before >= 0 && after <= 100
    && Math.floor(after) >= Math.floor(before) && age >= 0 && age < seconds * 1000;
}

function configuredBudgetTokens(windowSize) {
  const value = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW || "";
  // Plain token counts in the documented range work across versions. Suffixes,
  // invalid values and native defaults have version-dependent interpretations.
  if (!/^[0-9]+$/.test(value)) return null;
  const tokens = Number(value);
  if (!Number.isSafeInteger(tokens) || tokens < 100000 || tokens > 1000000
    || !Number.isSafeInteger(windowSize) || windowSize <= 0) return null;
  return Math.min(tokens, windowSize);
}

function resolveOutputPath(target, raw) {
  if (target.endsWith(".json")) {
    return target;
  }

  const sessionKey = process.env.OPENRIG_SESSION_NAME || raw.session_name || raw.session_id;
  if (!sessionKey) {
    return null;
  }

  const safe = String(sessionKey).replace(/[^a-zA-Z0-9@._-]/g, "_");
  return path.join(target, safe + ".json");
}

function normalizeRateLimits(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const result = {};
  for (const key of ["five_hour", "seven_day"]) {
    const window = value[key];
    if (!window || typeof window !== "object" || Array.isArray(window)) continue;
    const resetsAt = typeof window.resets_at === "number"
      ? unixSecondsToIso(window.resets_at)
      : window.resets_at;
    if (typeof window.used_percentage !== "number" || !Number.isFinite(window.used_percentage)
      || typeof resetsAt !== "string") continue;
    result[key] = { usedPercent: window.used_percentage, resetsAt };
  }
  return result.five_hour || result.seven_day ? result : null;
}

function unixSecondsToIso(value) {
  if (!Number.isFinite(value)) return null;
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function writeJsonAtomic(outputPath, value) {
  const tmpPath = outputPath + ".tmp-" + randomUUID();
  const dir = path.dirname(outputPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(value), "utf-8");
    fs.renameSync(tmpPath, outputPath);
  } catch (error) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Keep the original write or rename error.
    }
    throw error;
  }
}
