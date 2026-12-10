// Creates or focuses a Herdr Space for an OpenRig rig with every live seat
// arranged in split panes inside a single tab via `hc attach` viewer clients
// (so closing a pane or Space never kills daemon-owned seat terminals).
import { exec, notify, panes, run, setShared, shared, spaces } from "herdr";

function localCoreAddress(herdrAddress, machine) {
  const raw = String(herdrAddress || "").trim();
  if (!raw) return "";
  if (machine && raw.startsWith(`${machine}/`)) {
    return raw.slice(machine.length + 1);
  }
  const slash = raw.indexOf("/");
  return slash >= 0 ? raw.slice(slash + 1) : raw;
}

const HOME_DIR = /^(?:~|\/root|\/(?:home|Users)\/[^/]+)\/?$/;
const PROJECT_MAX = 32;

function baseName(dir) {
  const parts = String(dir || "").replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || "";
}

// The folder most of the rig's seats work in (their cwd's last part), or "" when they sit in a home folder.
export function rigProject(rig) {
  const counts = new Map();
  for (const s of rig?.seats || []) {
    const cwd = String(s?.cwd || "").trim();
    if (!cwd || HOME_DIR.test(cwd)) continue;
    const name = baseName(cwd);
    if (name) counts.set(name, (counts.get(name) || 0) + 1);
  }
  let best = "";
  for (const [name, n] of counts) if (!best || n > counts.get(best)) best = name;
  return best;
}

// What a rig's Space is called: "<project> · <team>", e.g. "crossplane-dev-portal-openshift-multik8s · factory".
// A long project name keeps its start and end ("crossplane-dev-p…ift-multik8s"), which is what tells worktrees apart.
export function rigSpaceName(rig) {
  const team = String(rig?.name || "");
  let project = rigProject(rig);
  if (!project || project === team) return team;
  if (project.length > PROJECT_MAX) {
    const head = Math.ceil((PROJECT_MAX - 1) / 2);
    project = `${project.slice(0, head)}…${project.slice(project.length - (PROJECT_MAX - 1 - head))}`;
  }
  return `${project} · ${team}`;
}

// A rig's Space is the one holding a tab named after the rig (ensureRigSpace names it so); its visible name can be
// anything. A Space someone named exactly after the rig (how Spaces were named before) counts too.
export function isRigSpace(sp, rigName, machine) {
  if (!sp || !rigName || (sp.machine || null) !== (machine || null)) return false;
  if ((sp.tabs || []).some((tb) => tb && tb.named && tb.name === rigName)) return true;
  return Boolean(sp.named && sp.name === rigName);
}

// Which Space is each rig's, by Space id: herdr keeps a Space's id whatever it or its tabs are renamed to, and shared
// values persist across app restarts. Key: "<machine>|<rig name>" ("" for this computer). Other mods read it too.
export const RIG_SPACES = "openrig.rigSpaces";
const spaceKey = (rigName, machine) => `${machine || ""}|${rigName}`;

export function recordRigSpace(rigName, machine, spaceId) {
  if (!rigName || !spaceId) return;
  const map = shared(RIG_SPACES) || {};
  const key = spaceKey(rigName, machine);
  if (map[key] === spaceId) return;
  setShared(RIG_SPACES, { ...map, [key]: spaceId });
}

// The rig's Space: the one recorded for it if it's still open, else one found by its rig-named tab or legacy name.
export function findRigSpace(rigName, machine) {
  const all = spaces() || [];
  const id = (shared(RIG_SPACES) || {})[spaceKey(rigName, machine)];
  const recorded = id ? all.find((sp) => sp && sp.id === id && (sp.machine || null) === (machine || null)) : null;
  return recorded || all.find((sp) => isRigSpace(sp, rigName, machine)) || null;
}

// The seat viewer panes OpenRig made, by pane id: { space, rig, machine, address } (address: the seat terminal it
// attaches to). Persisted, so after a restart OpenRig still knows which panes are its own. Only these are ever
// closed when their seat ends: a pane the person made, even in a rig's Space, never is.
export const SEAT_VIEWERS = "openrig.seatViewerPanes";
const VIEWER_MAX = 500;
export function recordSeatPane(paneId, spaceId, rigName, machine, address, seat) {
  if (!paneId || !spaceId || !rigName) return;
  const map = { ...(shared(SEAT_VIEWERS) || {}) };
  map[paneId] = { space: spaceId, rig: rigName, machine: machine || null, address: address || "", seat: seat || "" };
  const ids = Object.keys(map);
  for (const id of ids.slice(0, Math.max(0, ids.length - VIEWER_MAX))) delete map[id];
  setShared(SEAT_VIEWERS, map);
}

// How long a seat must be gone before its viewer closes: a restart or a slow poll doesn't close it.
export const ENDED_GRACE_MS = 20000;

// Whether a viewer's seat ended, on the daemon's word (seat.running), never on the app's terminal list alone: its rig
// is gone; its seat is gone or not running; or the seat runs on a different terminal it knows (relaunched). A running
// seat whose terminal the app can't see right now (herdr-core unreachable, say) is unknown, not ended.
function viewerEnded(snap, v) {
  const rig = (snap.rigs || []).find((r) => r && r.name === v.rig);
  if (!rig) return true;
  const seats = rig.seats || [];
  if (seats.some((s) => s && s.running && s.herdrAddress === v.address)) return false;
  const seat = v.seat ? seats.find((s) => s && (s.sessionName === v.seat || s.logicalId === v.seat)) : null;
  if (v.seat) return !seat || !seat.running || Boolean(seat.herdrAddress && seat.herdrAddress !== v.address);
  // A record without its seat (none are written so): ended only if no seat of the rig runs at all.
  return !seats.some((s) => s && s.running);
}

// Close the viewer panes of seats that ended: the rig was stopped, archived or deleted, or the seat's terminal is
// gone (a relaunched seat gets a new terminal and a new pane). Without this a viewer's `hc attach` ends and herdr
// leaves a plain login shell in its place. Acts only on a complete daemon read (snap.rigsComplete) of this machine,
// only on panes OpenRig made (SEAT_VIEWERS), and only once the seat has been gone ENDED_GRACE_MS (`since` remembers
// when each was first seen gone). A Space whose panes are all ended viewers is closed whole; a Space that also holds
// anything else keeps it, and loses only the ended viewers. Returns what it closed: { panes: [...], spaces: [...] }.
export function closeEndedSeatPanes(snap, machine, since, now = Date.now()) {
  const done = { panes: [], spaces: [] };
  const viewers = shared(SEAT_VIEWERS) || {};
  if (!snap?.connected || !snap.rigsComplete || Object.keys(viewers).length === 0) return done;
  const live = panes() || [];
  const livePane = new Set(live.map((p) => p && p.pane));
  const all = spaces() || [];
  const keep = { ...viewers };
  const ended = [];
  for (const [paneId, v] of Object.entries(viewers)) {
    if ((v.machine || null) !== (machine || null)) continue;
    if (!livePane.has(paneId)) { delete keep[paneId]; since.delete(paneId); continue; }
    if (!viewerEnded(snap, v)) { since.delete(paneId); continue; }
    if (!since.has(paneId)) since.set(paneId, now);
    if (now - since.get(paneId) >= ENDED_GRACE_MS) ended.push(paneId);
  }
  if (ended.length) {
    const endedSet = new Set(ended);
    const bySpace = new Map();
    for (const id of ended) {
      const sp = viewers[id].space;
      if (!bySpace.has(sp)) bySpace.set(sp, []);
      bySpace.get(sp).push(id);
    }
    for (const [spaceId, ids] of bySpace) {
      const sp = all.find((x) => x && x.id === spaceId);
      const tabIds = new Set((sp?.tabs || []).map((tb) => tb.id));
      const inSpace = live.filter((p) => p && tabIds.has(p.tab));
      if (sp && inSpace.length > 0 && inSpace.every((p) => endedSet.has(p.pane))) {
        run("space.close", { id: spaceId, confirmed: true });
        done.spaces.push(spaceId);
        const rigs = { ...(shared(RIG_SPACES) || {}) };
        for (const [key, id] of Object.entries(rigs)) if (id === spaceId) delete rigs[key];
        setShared(RIG_SPACES, rigs);
      } else {
        for (const id of ids) run("pane.close", { pane: id });
      }
      for (const id of ids) { delete keep[id]; since.delete(id); done.panes.push(id); }
    }
  }
  if (Object.keys(keep).length !== Object.keys(viewers).length) setShared(SEAT_VIEWERS, keep);
  return done;
}

// Seat panes already placed or asked for (see missingSeats), kept across restarts so a pane the person closed stays
// closed. Bounded: the newest 500.
export const ASKED_PANES = "openrig.seatPanesAsked";
export function loadAskedPanes() {
  const raw = shared(ASKED_PANES);
  return new Set(Array.isArray(raw) ? raw.filter((k) => typeof k === "string") : []);
}
export function saveAskedPanes(set) {
  const list = [...set].slice(-500);
  const prev = shared(ASKED_PANES);
  if (Array.isArray(prev) && prev.length === list.length && prev.every((k, i) => k === list[i])) return;
  setShared(ASKED_PANES, list);
}

// Gives a rig's Space its meaningful name when it still has the old one (just the rig's name) or none. A name the
// person chose is kept. `renamed` remembers Spaces already asked, so a rename in flight isn't sent again.
export function syncRigSpaceName(sp, rig, renamed) {
  if (!sp?.id || !rig?.name) return false;
  const want = rigSpaceName(rig);
  if (sp.name === want || (sp.named && sp.name !== rig.name)) return false;
  const key = `${sp.id}\0${want}`;
  if (renamed?.has(key)) return false;
  renamed?.add(key);
  run("space.rename", { id: sp.id, name: want });
  return true;
}

async function herdrDo(command, args) {
  const cliArgs = ["do", command, ...args];
  const r = await exec("herdr-app", cliArgs, { timeout: 15000 });
  let json = null;
  try {
    json = r.stdout ? JSON.parse(r.stdout) : null;
  } catch {
    /* non-json */
  }
  if (r.code !== 0 || json?.error) {
    return { ok: false, json, error: String(json?.error || r.stderr || r.stdout || `herdr-app exit ${r.code}`).trim() };
  }
  return { ok: true, json, error: null };
}

async function findPaneIdForTerminal(spaceId, tabId, terminalAddr) {
  const live = (panes() || []).find(
    (p) => p && p.terminal === terminalAddr && (!tabId || p.tab === tabId),
  );
  if (live?.pane) return live.pane;

  const r = await exec("herdr-app", ["ls"], { timeout: 10000 });
  if (r.code !== 0 || !r.stdout) return null;
  try {
    const parsed = JSON.parse(r.stdout);
    for (const sp of parsed.spaces || []) {
      if (spaceId && sp.id !== spaceId) continue;
      for (const tab of sp.tabs || []) {
        if (tabId && tab.id !== tabId) continue;
        for (const t of tab.terminals || []) {
          if (t.terminal === terminalAddr && t.pane) return t.pane;
        }
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

export function focusRigSpace(spaceObj, seatLogicalId = null) {
  if (!spaceObj?.id) return false;
  run("space.select", { id: spaceObj.id });
  run("layout.select", { stack: "openrig-stage", child: "openrig-tabs" });
  if (seatLogicalId) {
    const tabIds = new Set((spaceObj.tabs || []).map((tb) => tb.id));
    const hit = (panes() || []).find(
      (p) => p && tabIds.has(p.tab) && (p.name === seatLogicalId || p.title === seatLogicalId),
    );
    if (hit?.pane) {
      run("pane.focus", { pane: hit.pane });
    }
  }
  return true;
}

// The seats a rig's Space shows: live ones with a core terminal (the legacy `rig tui` seat only when not hidden).
function spaceSeats(rig, hideLegacyTui) {
  return (rig.seats || []).filter(
    (s) => s.alive && s.herdrAddress && !(hideLegacyTui && s.logicalId === "operator.human" && s.runtime === "terminal"),
  );
}

function seatPane(sp, logicalId) {
  const tabIds = new Set((sp.tabs || []).map((tb) => tb.id));
  return (panes() || []).find(
    (p) => p && tabIds.has(p.tab) && (p.name === logicalId || p.title === logicalId),
  ) || null;
}

const paneKey = (sp, seat) => `${sp.id}\0${seat.herdrAddress}`;

// The tab OpenRig made for the rig (named after it). Panes are only ever added there, never into a tab the person made.
function rigTabOf(sp, rig, machine) {
  const named = (sp?.tabs || []).find((tb) => tb && tb.named && tb.name === rig.name);
  if (named) return named;
  // A Space OpenRig made and recorded for this rig keeps its rig tab even if the person renamed it: the tab holding
  // the rig's seat panes. Never a tab of a Space the person made.
  if ((shared(RIG_SPACES) || {})[spaceKey(rig.name, machine)] !== sp?.id) return null;
  const tabIds = new Set((sp.tabs || []).map((tb) => tb.id));
  const seatNames = new Set((rig.seats || []).map((s) => s.logicalId));
  const hit = (panes() || []).find((p) => p && tabIds.has(p.tab) && (seatNames.has(p.name) || seatNames.has(p.title)));
  return hit ? (sp.tabs || []).find((tb) => tb.id === hit.tab) || null : null;
}

// Live seats with no pane in the rig's Space and not asked for before (`added`, keyed by the seat's terminal, so a
// restarted seat with a new terminal gets a pane again while a pane the person closed stays closed).
export function missingSeats(sp, rig, opts = {}) {
  if (!sp?.id || !rigTabOf(sp, rig, opts.machine)) return [];
  const added = opts.added || new Set();
  return spaceSeats(rig, opts.hideLegacyTui !== false).filter(
    (s) => !seatPane(sp, s.logicalId) && !added.has(paneKey(sp, s)),
  );
}

// Seats that came up after the Space was made (a rig's seats launch one after another) get a viewer pane of their
// own in the rig's tab, split off its last pane. Viewers are `hc attach` clients, so closing one never touches the
// seat's terminal. `added` lives as long as the app: after a restart a closed seat pane comes back.
export async function addMissingSeatPanes(sp, rig, machine, opts = {}) {
  const added = opts.added || new Set();
  const missing = missingSeats(sp, rig, { ...opts, machine, added });
  if (missing.length === 0) return 0;
  const rigTab = rigTabOf(sp, rig, machine);
  const tabPanes = (panes() || []).filter((p) => p && p.tab === rigTab.id);
  let anchor = tabPanes.length ? tabPanes[tabPanes.length - 1].pane : null;
  if (!anchor) return 0;
  let count = tabPanes.length;
  let made = 0;
  for (const seat of missing) {
    added.add(paneKey(sp, seat));
    const argvJson = JSON.stringify(["hc", "attach", "--history", "200", localCoreAddress(seat.herdrAddress, machine)]);
    const split = await herdrDo("pane.split", [
      "--direction", count % 2 === 1 ? "right" : "down",
      "--pane", anchor,
      "--argv", argvJson,
    ]);
    if (!split.ok || !split.json?.pane) continue;
    recordSeatPane(split.json.pane, sp.id, rig.name, machine, seat.herdrAddress, seat.sessionName || seat.logicalId);
    await herdrDo("pane.rename", ["--pane", split.json.pane, "--name", seat.logicalId]);
    anchor = split.json.pane;
    count += 1;
    made += 1;
  }
  return made;
}

export async function ensureRigSpace(rig, conn, opts = {}) {
  const focus = opts.focus !== false;
  const hideLegacyTui = opts.hideLegacyTui !== false;
  const seatLogicalId = opts.seatLogicalId || null;
  const machine = conn?.machine || null;

  const existing = findRigSpace(rig.name, machine);
  if (existing) {
    recordRigSpace(rig.name, machine, existing.id);
    syncRigSpaceName(existing, rig, opts.renamed);
    await addMissingSeatPanes(existing, rig, machine, { hideLegacyTui, added: opts.addedPanes });
    if (focus) focusRigSpace(existing, seatLogicalId);
    return { ok: true, created: false, spaceId: existing.id };
  }

  const rigSeats = spaceSeats(rig, hideLegacyTui);
  if (rigSeats.length === 0) {
    if (opts.interactive) {
      notify({
        title: `No live seats in ${rig.name}`,
        body: "Start or restore the rig first before opening its Space.",
        level: "warning",
      });
    }
    return { ok: false, error: "no_live_seats" };
  }

  const folder = rigSeats.find((s) => s.cwd)?.cwd || "";
  const firstSeat = rigSeats[0];
  const firstLocal = localCoreAddress(firstSeat.herdrAddress, machine);
  const firstArgv = JSON.stringify(["hc", "attach", "--history", "200", firstLocal]);

  const spaceArgs = [
    "--name", rigSpaceName(rig),
    "--tab", rig.name,
    "--argv", firstArgv,
    "--focus", focus ? "true" : "false",
  ];
  if (folder) spaceArgs.push("--folder", folder);
  if (machine) spaceArgs.push("--machine", machine);

  const created = await herdrDo("space.new", spaceArgs);
  if (!created.ok || !created.json?.space) {
    if (opts.interactive) {
      notify({
        title: `Could not open Space for ${rig.name}`,
        body: created.error || "space.new failed",
        level: "error",
      });
    }
    return { ok: false, error: created.error || "space_new_failed" };
  }

  const spaceId = created.json.space;
  const tabId = created.json.tab || null;
  recordRigSpace(rig.name, machine, spaceId);
  // Every seat this creation places counts as asked, even if a rename below fails and its pane stays unnamed.
  for (const seat of rigSeats) opts.addedPanes?.add(paneKey({ id: spaceId }, seat));
  const firstPaneId = await findPaneIdForTerminal(spaceId, tabId, created.json.terminal);
  if (!firstPaneId) {
    if (focus) {
      run("space.select", { id: spaceId });
      run("layout.select", { stack: "openrig-stage", child: "openrig-tabs" });
    }
    return { ok: true, created: true, spaceId };
  }

  recordSeatPane(firstPaneId, spaceId, rig.name, machine, firstSeat.herdrAddress, firstSeat.sessionName || firstSeat.logicalId);
  await herdrDo("pane.rename", ["--pane", firstPaneId, "--name", firstSeat.logicalId]);

  const cols = Math.max(1, Math.ceil(Math.sqrt(rigSeats.length)));
  const colBottom = [firstPaneId];
  let targetFocusPane = firstSeat.logicalId === seatLogicalId ? firstPaneId : firstPaneId;

  for (let i = 1; i < rigSeats.length; i++) {
    const seat = rigSeats[i];
    const localAddr = localCoreAddress(seat.herdrAddress, machine);
    const argvJson = JSON.stringify(["hc", "attach", "--history", "200", localAddr]);
    const direction = i < cols ? "right" : "down";
    const colIdx = i < cols ? i - 1 : i % cols;
    const anchorPane = colBottom[colIdx] || firstPaneId;

    const split = await herdrDo("pane.split", [
      "--direction", direction,
      "--pane", anchorPane,
      "--argv", argvJson,
    ]);
    if (split.ok && split.json?.pane) {
      const newPane = split.json.pane;
      recordSeatPane(newPane, spaceId, rig.name, machine, seat.herdrAddress, seat.sessionName || seat.logicalId);
      if (i < cols) colBottom.push(newPane);
      else colBottom[colIdx] = newPane;
      await herdrDo("pane.rename", ["--pane", newPane, "--name", seat.logicalId]);
      if (seatLogicalId && seat.logicalId === seatLogicalId) {
        targetFocusPane = newPane;
      }
    }
  }

  if (focus) {
    run("space.select", { id: spaceId });
    run("layout.select", { stack: "openrig-stage", child: "openrig-tabs" });
    if (targetFocusPane) run("pane.focus", { pane: targetFocusPane });
  }
  return { ok: true, created: true, spaceId };
}
