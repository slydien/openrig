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

export function findRigSpace(rigName, machine) {
  const wantMachine = machine || null;
  return (spaces() || []).find(
    (sp) => sp && sp.name === rigName && (sp.machine || null) === wantMachine,
  ) || null;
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

export async function ensureRigSpace(rig, conn, opts = {}) {
  const focus = opts.focus !== false;
  const hideLegacyTui = opts.hideLegacyTui !== false;
  const seatLogicalId = opts.seatLogicalId || null;
  const machine = conn?.machine || null;

  const existing = findRigSpace(rig.name, machine);
  if (existing) {
    if (focus) focusRigSpace(existing, seatLogicalId);
    return { ok: true, created: false, spaceId: existing.id };
  }

  const rigSeats = (rig.seats || []).filter(
    (s) => s.alive && s.herdrAddress && !(hideLegacyTui && s.logicalId === "operator.human" && s.runtime === "terminal"),
  );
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
    "--name", rig.name,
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
