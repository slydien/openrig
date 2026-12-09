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

function stripAnsi(text) {
  return String(text || "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function parseTerminalPrompt(content) {
  const lines = stripAnsi(content).replace(/\r/g, "").split("\n");
  // Find the bottom-most numbered menu (1., 2., 3., ...) from Claude/Antigravity/Codex prompts.
  const optionRe = /^\s*(?:[❯›>]\s*)?(\d+)\.\s+(.+?)\s*$/;
  let menuEnd = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (optionRe.test(lines[i])) { menuEnd = i; break; }
  }
  const options = [];
  let menuStart = menuEnd;
  if (menuEnd >= 0) {
    let pendingWrapped = [];
    for (let i = menuEnd; i >= 0; i--) {
      const m = lines[i].match(optionRe);
      if (m) {
        const joined = [m[2].trim(), ...pendingWrapped].join(" ").replace(/\s+/g, " ");
        const label = joined.replace(/\s*\(shift\+tab\)\s*$/i, "").trim();
        options.unshift({
          key: m[1],
          label,
          deny: /^(no|deny|reject|cancel)\b/i.test(label),
        });
        pendingWrapped = [];
        menuStart = i;
        if (Number(m[1]) <= 1) break;
      } else if (lines[i].trim() === "") {
        continue;
      } else {
        // Handle wrapped continuation lines of a numbered option (indented lines between N. and N+1.)
        const trimmed = lines[i].trim();
        const isRule = /^[─╌═\-]{4,}$/.test(trimmed);
        let hasOptionAbove = false;
        if (!isRule && /^\s{3,}\S/.test(lines[i])) {
          for (let j = i - 1; j >= Math.max(0, i - 5); j--) {
            if (optionRe.test(lines[j])) { hasOptionAbove = true; break; }
            if (lines[j].trim() === "" || /^[─╌═\-]{4,}$/.test(lines[j].trim())) break;
          }
        }
        if (hasOptionAbove) {
          pendingWrapped.unshift(trimmed);
          continue;
        }
        break;
      }
    }
  }

  let question = "";
  if (menuStart > 0) {
    for (let i = menuStart - 1; i >= Math.max(0, menuStart - 6); i--) {
      const trimmed = lines[i].trim();
      if (!trimmed || /^[─╌═\-]+$/.test(trimmed)) continue;
      question = trimmed;
      break;
    }
  }

  // Extract the prompt header above the preview block (e.g. "Create file" + path, or "Bash(...)").
  let detail = "";
  const searchTop = Math.max(0, (menuStart >= 0 ? menuStart : lines.length) - 35);
  const searchEnd = menuStart >= 0 ? menuStart : lines.length;
  for (let i = searchTop; i < searchEnd; i++) {
    const t = lines[i].trim();
    if (/^[─═]{8,}$/.test(t) && i + 1 < searchEnd) {
      const header = [];
      for (let j = i + 1; j < Math.min(searchEnd, i + 4); j++) {
        const h = lines[j].trim();
        if (!h || /^[─╌═\-]{6,}$/.test(h)) break;
        if (h === question) break;
        header.push(h);
      }
      if (header.length) detail = header.join(" · ");
    }
  }
  if (!detail) {
    for (let i = searchEnd - 1; i >= searchTop; i--) {
      const t = lines[i].trim();
      if (/^[●•]\s*(Bash|Write|Edit|Read|Create|Run)\b/.test(t)) {
        detail = t.replace(/^[●•]\s*/, "");
        break;
      }
    }
  }

  return { question, detail, options };
}

function parseOperatorBrief(content) {
  const rawLines = stripAnsi(content).replace(/\r/g, "").split("\n");
  // Trim composer footer from the bottom-most horizontal rule down.
  let end = rawLines.length;
  for (let i = rawLines.length - 1; i >= 0; i--) {
    const t = rawLines[i].trim();
    if (/^─{10,}/.test(t)) {
      end = i;
      break;
    }
  }
  const lines = rawLines.slice(0, end);

  let doneAt = null;
  let recap = "";
  let bodyEnd = lines.length;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 12); i--) {
    const t = lines[i].trim();
    if (!t) continue;
    const doneMatch = t.match(/^✻\s+.*?\b(done\s+[^·]+)$/i);
    if (doneMatch) {
      doneAt = doneMatch[1].trim();
      bodyEnd = Math.min(bodyEnd, i);
      continue;
    }
    if (/^✻\s+\S+/.test(t) || /^[·✶✢✳✽⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+.*(?:…|\.{3})/.test(t) || /^⎿\s+Tip:/.test(t)) {
      bodyEnd = Math.min(bodyEnd, i);
      continue;
    }
    if (/^※\s*recap:/i.test(t)) {
      const parts = [t.replace(/^※\s*recap:\s*/i, "")];
      for (let j = i + 1; j < lines.length; j++) {
        const cont = lines[j].trim();
        if (!cont || /^─{6,}/.test(cont) || /^[❯●✻※]/.test(cont)) break;
        parts.push(cont);
      }
      recap = parts.join(" ").replace(/\s*\(turn off recaps[^)]*\)\s*$/i, "").trim();
      bodyEnd = Math.min(bodyEnd, i);
    }
  }

  const toolCallRe = /^●\s+(?:Bash|Read|Write|Edit|Glob|Grep|Agent|Search|Searched|WebFetch|WebSearch|Skill|Task|ToolSearch|NotebookEdit|MCP)\b/;
  let start = -1;
  for (let i = bodyEnd - 1; i >= 0; i--) {
    const t = lines[i].trim();
    if (/^❯\s/.test(t)) break;
    if (/^●\s+\S/.test(t) && !toolCallRe.test(t)) {
      start = i;
      break;
    }
  }

  let body = "";
  if (start >= 0) {
    const paragraphs = [];
    let cur = [];
    const flush = () => {
      if (cur.length) {
        paragraphs.push(cur.join(" ").replace(/\s+/g, " ").trim());
        cur = [];
      }
    };
    for (let i = start; i < bodyEnd; i++) {
      const raw = lines[i];
      const t = raw.trim();
      if (!t) { flush(); continue; }
      if (/^[✻※]/.test(t) || /^─{8,}/.test(t) || /^❯\s/.test(t)) break;
      if (i > start && /^●\s/.test(t)) break;
      const clean = i === start ? t.replace(/^●\s+/, "") : t;
      if (/^(?:\d+\.\s+|[-*•▎]\s+)/.test(clean)) {
        flush();
        paragraphs.push(clean);
      } else {
        cur.push(clean);
      }
    }
    flush();
    body = paragraphs.join("\n\n").trim();
  }

  if (body.length > 1400) body = `${body.slice(0, 1397)}…`;
  return {
    recap: recap || null,
    body: body || recap || "",
    doneAt,
  };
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
      const needsInput = Boolean(
        (n.activityState?.needsInput?.count ?? 0) > 0
        || n.activityState?.display === "needs-input"
        || n.agentActivity?.state === "needs_input",
      );
      const needsInputReason = n.activityState?.needsInput?.reason
        || n.agentActivity?.reason
        || n.agentActivity?.evidence
        || null;
      const rawStatus = needsInput
        ? "blocked"
        : (core?.status || n.activityStatus || n.activity || n.sessionStatus || n.status || "idle");
      const seatObj = {
        id: n.nodeId || n.id || sessionName,
        rigId,
        rigName,
        pod: n.podNamespace || n.pod || "default",
        logicalId: n.logicalId || n.name || sessionName.split("@")[0],
        sessionName,
        runtime: n.runtime || core?.program?.key || "unknown",
        model: n.model || n.modelName || null,
        status: String(rawStatus).toLowerCase(),
        alive: Boolean(core || n.alive || n.sessionAlive || n.sessionStatus === "running" || n.lifecycleState === "running" || n.status === "running" || n.status === "active"),
        needsAttention: Boolean(n.needsAttention || needsInput),
        needsInput,
        needsInputReason,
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

  const [psRes, rigsRes, humanGateRes, myQueueRes, pulseRes, queueRes, parkedRes, attnRes, usageRes] = await Promise.all([
    daemonRequest(conn, "/api/ps", { timeoutMs: 4000 }),
    daemonRequest(conn, "/api/rigs/summary", { timeoutMs: 4000 }),
    daemonRequest(conn, "/api/mission-control/views/human-gate", { timeoutMs: 4000 }),
    daemonRequest(conn, "/api/mission-control/views/my-queue", { timeoutMs: 4000 }),
    daemonRequest(conn, "/api/mission-control/views/active-work", { timeoutMs: 4000 }),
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

  // Merge human-gate rows, my-queue rows, attention items, and live seats waiting at terminal prompts.
  const inboxItems = [];
  const seenIds = new Set();
  const pushItem = (item) => {
    const key = String(item.id || item.askId || item.qitemId || `${item.kind}:${item.seat || ""}`);
    if (!key || seenIds.has(key)) return;
    seenIds.add(key);
    inboxItems.push(item);
  };

  for (const row of Array.isArray(humanGateRes.json?.rows) ? humanGateRes.json.rows : []) pushItem(row);
  for (const row of Array.isArray(myQueueRes.json?.rows) ? myQueueRes.json.rows : []) pushItem(row);
  for (const item of Array.isArray(attnRes.json?.items) ? attnRes.json.items : []) pushItem(item);

  const promptSeats = seats.filter((s) => s.alive && s.needsInput);
  const operatorSeat = seats.find(
    (s) => s.alive && (s.sessionName === "operator-agent@kernel" || s.logicalId === "operator.agent"),
  ) || null;
  let operatorInfo = operatorSeat
    ? {
        seat: operatorSeat.sessionName,
        rigId: operatorSeat.rigId,
        rigName: operatorSeat.rigName,
        logicalId: operatorSeat.logicalId,
        herdrAddress: operatorSeat.herdrAddress,
        status: operatorSeat.status,
        working: operatorSeat.status === "working" || operatorSeat.status === "busy",
        recap: null,
        body: "",
        doneAt: null,
      }
    : null;

  await Promise.all([
    ...promptSeats.map(async (seat) => {
      const cap = await daemonRequest(conn, "/api/transport/capture", {
        method: "POST",
        body: { session: seat.sessionName, lines: 35 },
        timeoutMs: 4000,
      });
      const parsed = cap.ok && cap.json?.content ? parseTerminalPrompt(cap.json.content) : { question: "", detail: "", options: [] };
      pushItem({
        id: `term-perm:${seat.sessionName}`,
        kind: "terminal_permission",
        seat: seat.sessionName,
        title: parsed.question || `${seat.logicalId} waiting for permission`,
        detail: parsed.detail || seat.needsInputReason || "Permission prompt in seat terminal",
        options: parsed.options.length > 0
          ? parsed.options
          : [
              { key: "1", label: "Yes", deny: false },
              { key: "3", label: "No", deny: true },
            ],
      });
    }),
    ...(operatorSeat
      ? [
          (async () => {
            const cap = await daemonRequest(conn, "/api/transport/capture", {
              method: "POST",
              body: { session: operatorSeat.sessionName, lines: 65 },
              timeoutMs: 4000,
            });
            if (cap.ok && cap.json?.content) {
              const brief = parseOperatorBrief(cap.json.content);
              operatorInfo = { ...operatorInfo, ...brief };
            }
          })(),
        ]
      : []),
  ]);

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

  const attentionCount = Math.max(
    inboxItems.length,
    typeof attnRes.json?.count === "number" ? attnRes.json.count : 0,
  );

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
    operator: operatorInfo,
    parked: parkedItems,
    queue: queueItems,
    pulse: pulseRes.json || null,
    usage: Object.values(usageProviders),
    attentionCount,
  };
}
