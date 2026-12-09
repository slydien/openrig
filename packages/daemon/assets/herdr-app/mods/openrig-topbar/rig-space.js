// Creates or focuses a Herdr Space for an OpenRig rig with every live seat
// arranged in split panes inside a single tab via `hc attach` viewer clients
// (so closing a pane or Space never kills daemon-owned seat terminals).
import { exec, notify, panes, run, spaces } from "herdr";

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

export function findRigSpace(rigName, machine) {
  return (spaces() || []).find((sp) => isRigSpace(sp, rigName, machine)) || null;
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
function rigTabOf(sp, rig) {
  return (sp?.tabs || []).find((tb) => tb && tb.named && tb.name === rig.name) || null;
}

// Live seats with no pane in the rig's Space and not asked for before (`added`, keyed by the seat's terminal, so a
// restarted seat with a new terminal gets a pane again while a pane the person closed stays closed).
export function missingSeats(sp, rig, opts = {}) {
  if (!sp?.id || !rigTabOf(sp, rig)) return [];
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
  const missing = missingSeats(sp, rig, { ...opts, added });
  if (missing.length === 0) return 0;
  const rigTab = rigTabOf(sp, rig);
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
