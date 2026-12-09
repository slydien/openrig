// Daemon discovery + HTTP bridge for OpenRig Mission Control in herdr-app.
// Supports both local daemons (direct `fetch`) and remote machines connected
// through herdr-core (`readTextFile(..., { on })` + `exec("curl", ..., { on })`).
import { exec, home, readTextFile, terminals } from "herdr";

const DEFAULT_BASE_URL = "http://127.0.0.1:7433";

function trimTrailingSlash(url) {
  return String(url || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

export async function discoverConnection(machine, overrideUrl) {
  const daemonPath = machine ? ".openrig/daemon.json" : `${home()}/.openrig/daemon.json`;
  let baseUrl = overrideUrl ? trimTrailingSlash(overrideUrl) : DEFAULT_BASE_URL;
  let token = null;
  let pid = null;
  try {
    const raw = await readTextFile(daemonPath, machine ? { on: machine } : undefined);
    if (raw) {
      const info = JSON.parse(raw);
      if (!overrideUrl) {
        if (typeof info.url === "string" && info.url.trim()) {
          baseUrl = trimTrailingSlash(info.url.trim());
        } else if (typeof info.port === "number" && info.port > 0) {
          const host = typeof info.host === "string" && info.host.trim() && info.host !== "0.0.0.0"
            ? info.host.trim()
            : "127.0.0.1";
          baseUrl = `http://${host}:${info.port}`;
        }
      }
      if (typeof info.token === "string" && info.token.trim()) token = info.token.trim();
      else if (typeof info.authToken === "string" && info.authToken.trim()) token = info.authToken.trim();
      else if (typeof info.missionControlToken === "string" && info.missionControlToken.trim()) token = info.missionControlToken.trim();
      if (typeof info.pid === "number") pid = info.pid;
    }
  } catch {
    // Missing or unreadable daemon.json falls back to DEFAULT_BASE_URL.
  }
  return { baseUrl, token, machine: machine ?? null, pid };
}

export async function daemonRequest(conn, apiPath, opts = {}) {
  const method = opts.method || "GET";
  const url = `${trimTrailingSlash(conn?.baseUrl)}${apiPath}`;
  const headers = { Accept: "application/json" };
  if (conn?.token) headers["Authorization"] = `Bearer ${conn.token}`;
  let bodyText = null;
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    bodyText = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
  }

  if (conn?.machine) {
    const args = ["-sS", "--max-time", String(Math.ceil((opts.timeoutMs || 5000) / 1000)), "-X", method, "-w", "\n%{http_code}"];
    for (const [k, v] of Object.entries(headers)) args.push("-H", `${k}: ${v}`);
    if (bodyText !== null) args.push("--data-raw", bodyText);
    args.push(url);
    const res = await exec("curl", args, { on: conn.machine, timeout: (opts.timeoutMs || 5000) + 1500 });
    if (res.code !== 0) {
      return { ok: false, status: 0, error: (res.stderr || res.stdout || `curl exit ${res.code}`).trim() };
    }
    const idx = res.stdout.lastIndexOf("\n");
    const status = idx >= 0 ? Number(res.stdout.slice(idx + 1).trim()) : 200;
    const payload = idx >= 0 ? res.stdout.slice(0, idx) : res.stdout;
    let json = null;
    try { json = payload ? JSON.parse(payload) : null; } catch { /* non-json */ }
    return {
      ok: status >= 200 && status < 300,
      status,
      json,
      text: payload,
      ...(status >= 200 && status < 300 ? {} : { error: json?.error || payload || `HTTP ${status}` }),
    };
  }

  try {
    const resp = await fetch(url, {
      method,
      headers,
      ...(bodyText !== null ? { body: bodyText } : {}),
    });
    const text = await resp.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-json */ }
    return {
      ok: resp.ok,
      status: resp.status,
      json,
      text,
      ...(resp.ok ? {} : { error: json?.error || text || `HTTP ${resp.status}` }),
    };
  } catch (err) {
    return { ok: false, status: 0, error: String(err?.message || err || "fetch failed") };
  }
}

/** Build a seatName -> live herdr-core terminal lookup from live `terminals()`. */
export function indexCoreSeatTerminals() {
  const bySeat = {};
  for (const t of terminals() || []) {
    if (!t || t.state !== "live") continue;
    const labels = t.labels || {};
    const seat = labels["openrig.seat"];
    if (!seat) continue;
    // Prefer canonical seat terminals over viewer wrappers.
    if (labels["openrig.role"] === "seat" || !bySeat[seat]) {
      bySeat[seat] = {
        address: t.address,
        status: t.status || null,
        program: t.program || null,
        title: t.title || "",
        cwd: t.cwd || null,
        role: labels["openrig.role"] || "seat",
      };
    }
  }
  return bySeat;
}

function normalizeRigList(psJson, rigsJson) {
  if (Array.isArray(psJson)) return psJson;
  if (Array.isArray(psJson?.rigs)) return psJson.rigs;
  if (Array.isArray(rigsJson)) return rigsJson;
  if (Array.isArray(rigsJson?.rigs)) return rigsJson.rigs;
  return [];
}

function normalizeSeats(rawRigs, nodesByRig, coreBySeat) {
  const rigs = [];
  const flatSeats = [];

  for (const r of rawRigs) {
    const rigId = r.rigId || r.id || r.name || "rig";
    const rigName = r.rigName || r.name || rigId;
    const rawNodes = Array.isArray(nodesByRig[rigId])
      ? nodesByRig[rigId]
      : Array.isArray(r.seats)
        ? r.seats
        : Array.isArray(r.nodes)
          ? r.nodes
          : [];
    const seats = rawNodes.map((n) => {
      const sessionName = n.canonicalSessionName || n.sessionName || n.seat || n.tmuxSession || `${n.logicalId || n.nodeId || n.id}@${rigName}`;
      const core = coreBySeat[sessionName] || null;
      const status = core?.status || n.activityStatus || n.activity || n.sessionStatus || n.status || "idle";
      const seatObj = {
        id: n.nodeId || n.id || sessionName,
        rigId,
        rigName,
        pod: n.podNamespace || n.pod || "default",
        logicalId: n.logicalId || n.name || sessionName.split("@")[0],
        sessionName,
        runtime: n.runtime || core?.program?.key || "unknown",
        model: n.model || n.modelName || null,
        status: String(status).toLowerCase(),
        alive: Boolean(core || n.alive || n.sessionAlive || n.sessionStatus === "running" || n.lifecycleState === "running" || n.status === "running" || n.status === "active"),
        contextPercent: typeof n.contextPercent === "number"
          ? n.contextPercent
          : typeof n.contextUsagePercent === "number"
            ? n.contextUsagePercent
            : null,
        parked: Boolean(n.parked || n.parkedWithBaton),
        herdrAddress: core?.address || n.terminalAddress || null,
        program: core?.program || null,
        cwd: n.cwd || core?.cwd || null,
      };
      flatSeats.push(seatObj);
      return seatObj;
    });
    rigs.push({
      id: rigId,
      name: rigName,
      status: r.lifecycleState || r.status || (seats.some((s) => s.alive) ? "running" : "stopped"),
      seats,
    });
  }
  return { rigs, seats: flatSeats };
}

export async function fetchMissionSnapshot(conn) {
  const health = await daemonRequest(conn, "/healthz", { timeoutMs: 3000 });
  if (!health.ok) {
    return {
      connected: false,
      error: health.error || "OpenRig daemon unreachable",
      fetchedAt: Date.now(),
      rigs: [],
      seats: [],
      needsYou: [],
      parked: [],
      queue: [],
      pulse: null,
      attentionCount: 0,
      version: null,
    };
  }

  const [psRes, rigsRes, inboxRes, pulseRes, queueRes, parkedRes, attnRes, usageRes] = await Promise.all([
    daemonRequest(conn, "/api/ps", { timeoutMs: 4000 }),
    daemonRequest(conn, "/api/rigs/summary", { timeoutMs: 4000 }),
    daemonRequest(conn, "/api/mission-control/views/inbox", { timeoutMs: 4000 }),
    daemonRequest(conn, "/api/mission-control/views/pulse", { timeoutMs: 4000 }),
    daemonRequest(conn, "/api/queue/list?limit=40", { timeoutMs: 4000 }),
    daemonRequest(conn, "/api/activity/parked", { timeoutMs: 4000 }),
    daemonRequest(conn, "/api/attention", { timeoutMs: 4000 }),
    daemonRequest(conn, "/api/provider/usage", { timeoutMs: 4000 }),
  ]);

  const rawRigs = normalizeRigList(psRes.json, rigsRes.json);
  const nodesByRig = {};
  await Promise.all(
    rawRigs.map(async (r) => {
      const rigId = r.rigId || r.id || r.name;
      if (!rigId) return;
      const nr = await daemonRequest(conn, `/api/rigs/${encodeURIComponent(rigId)}/nodes`, { timeoutMs: 4000 });
      if (nr.ok && Array.isArray(nr.json)) nodesByRig[rigId] = nr.json;
      else if (nr.ok && Array.isArray(nr.json?.nodes)) nodesByRig[rigId] = nr.json.nodes;
    }),
  );

  const coreBySeat = indexCoreSeatTerminals();
  const { rigs, seats } = normalizeSeats(rawRigs, nodesByRig, coreBySeat);

  const inboxItems = Array.isArray(inboxRes.json?.items)
    ? inboxRes.json.items
    : Array.isArray(inboxRes.json?.entries)
      ? inboxRes.json.entries
      : Array.isArray(attnRes.json?.items)
        ? attnRes.json.items
        : [];

  const queueItems = Array.isArray(queueRes.json?.items)
    ? queueRes.json.items
    : Array.isArray(queueRes.json?.qitems)
      ? queueRes.json.qitems
      : Array.isArray(queueRes.json)
        ? queueRes.json
        : [];

  const parkedItems = Array.isArray(parkedRes.json?.items)
    ? parkedRes.json.items
    : Array.isArray(parkedRes.json?.parked)
      ? parkedRes.json.parked
      : Array.isArray(parkedRes.json)
        ? parkedRes.json
        : [];

  const attentionCount = typeof attnRes.json?.count === "number"
    ? attnRes.json.count
    : inboxItems.length;

  // Deduplicate provider usage windows (freshest asOf / highest usedPercent per provider+window).
  const usageProviders = {};
  for (const hostEntry of Array.isArray(usageRes.json?.hostUsage) ? usageRes.json.hostUsage : []) {
    const key = String(hostEntry.provider || "unknown").toLowerCase();
    if (!usageProviders[key]) usageProviders[key] = { provider: key, windows: {} };
    for (const w of Array.isArray(hostEntry.windows) ? hostEntry.windows : []) {
      const wk = String(w.window || "");
      if (!wk) continue;
      const prev = usageProviders[key].windows[wk];
      const pct = typeof w.usedPercent === "number" ? w.usedPercent : null;
      const newer = !prev || (w.asOf && prev.asOf && w.asOf > prev.asOf) || (pct !== null && (prev.usedPercent ?? -1) < pct);
      if (newer) {
        usageProviders[key].windows[wk] = {
          window: wk,
          usedPercent: pct,
          resetsAt: w.resetsAt || null,
          asOf: w.asOf || null,
        };
      }
    }
  }

  return {
    connected: true,
    error: null,
    fetchedAt: Date.now(),
    version: health.json?.version || null,
    rigs,
    seats,
    needsYou: inboxItems,
    parked: parkedItems,
    queue: queueItems,
    pulse: pulseRes.json || null,
    usage: Object.values(usageProviders),
    attentionCount,
  };
}
