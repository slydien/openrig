// openrig-topbar's rig-space.js as herdr-app runs it: its own source with the "herdr" module replaced by fakes, so the
// Space naming, finding and renaming rules are exercised rather than restated.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const MODS = join(import.meta.dirname, "..", "assets", "herdr-app", "mods");
const SOURCE = readFileSync(join(MODS, "openrig-topbar", "rig-space.js"), "utf8");

interface Space { id: string; name: string; named: boolean; machine: string | null; tabs: { id: string; name: string; named: boolean }[] }

interface Pane { pane: string; tab: string; name: string; title?: string }

function load(spaces: Space[], livePanes: Pane[] = [], store: Record<string, unknown> = {}) {
  const runs: { command: string; args: unknown }[] = [];
  const dos: string[][] = [];
  let nextPane = 100;
  const body = `${SOURCE.replace(/^import .*$/gm, "").replace(/^export /gm, "")}
return { rigProject, rigSpaceName, isRigSpace, findRigSpace, syncRigSpaceName, addMissingSeatPanes, recordRigSpace,
  loadAskedPanes, saveAskedPanes, closeEndedSeatPanes, recordSeatPane, ENDED_GRACE_MS };`;
  const make = new Function("exec", "notify", "panes", "run", "setShared", "shared", "spaces", body);
  const api = make(
    // `herdr-app do <command> ...`: a split answers with a new pane id.
    async (_bin: string, args: string[]) => {
      dos.push(args);
      return { code: 0, stdout: args[1] === "pane.split" ? JSON.stringify({ pane: `p${nextPane++}` }) : "{}", stderr: "" };
    },
    () => null,
    () => livePanes,
    (command: string, args: unknown) => { runs.push({ command, args }); return null; },
    (key: string, value: unknown) => { store[key] = JSON.parse(JSON.stringify(value)); },
    (key: string) => store[key],
    () => spaces,
  );
  return { ...api, runs, dos, store };
}

const seat = (cwd: string | null) => ({ cwd, alive: true });
const factory = {
  name: "factory",
  seats: [
    seat("/home/ubuntu/projects/crossplane-dev-portal-openshift-multik8s"),
    seat("/home/ubuntu/projects/crossplane-dev-portal-openshift-multik8s"),
    seat("/home/ubuntu/projects/crossplane-dev-portal-openshift"),
  ],
};
const tab = (name: string, named = true) => ({ id: `t-${name}`, name, named });

describe("rig Space names", () => {
  it("names a rig's Space after the folder most of its seats work in, then the team", () => {
    const { rigSpaceName } = load([]);
    const [project, team] = rigSpaceName(factory).split(" · ");
    expect(team).toBe("factory");
    expect(project.length).toBeLessThanOrEqual(32);
    expect(project.startsWith("crossplane-dev")).toBe(true);
    expect(project.endsWith("multik8s")).toBe(true);
  });

  it("keeps a short project whole and falls back to the team when seats sit in a home folder", () => {
    const { rigSpaceName } = load([]);
    expect(rigSpaceName({ name: "starter", seats: [seat("/home/ubuntu/projects/openrig/")] })).toBe("openrig · starter");
    expect(rigSpaceName({ name: "kernel", seats: [seat("/home/ubuntu"), seat("/Users/lydien"), seat(null)] })).toBe("kernel");
    expect(rigSpaceName({ name: "openrig", seats: [seat("/x/openrig")] })).toBe("openrig");
  });

  it("finds a rig's Space by its tab named after the rig, whatever the Space is called", () => {
    const sp: Space = { id: "s1", name: "crossplane… · factory", named: true, machine: "ai-dev", tabs: [tab("factory")] };
    const { findRigSpace } = load([sp]);
    expect(findRigSpace("factory", "ai-dev")).toBe(sp);
    expect(findRigSpace("factory", null)).toBeNull();
    expect(findRigSpace("kernel", "ai-dev")).toBeNull();
  });

  it("still finds a Space named just after the rig, but not an unnamed one that happens to show the repo name", () => {
    const legacy: Space = { id: "s1", name: "factory", named: true, machine: null, tabs: [tab("1", false)] };
    const repoNamed: Space = { id: "s2", name: "factory", named: false, machine: null, tabs: [tab("1", false)] };
    expect(load([repoNamed, legacy]).findRigSpace("factory", null)).toBe(legacy);
    expect(load([repoNamed]).findRigSpace("factory", null)).toBeNull();
  });

  it("keeps finding the rig's Space by its recorded id after the person renames the Space and its rig tab", () => {
    const made: Space = { id: "s7", name: "proj · factory", named: true, machine: "ai-dev", tabs: [tab("factory")] };
    const store: Record<string, unknown> = {};
    load([made], [], store).recordRigSpace("factory", "ai-dev", "s7");
    const renamed: Space = { ...made, name: "my work", tabs: [tab("seats")] };
    const lookalike: Space = { id: "s8", name: "factory", named: true, machine: "ai-dev", tabs: [tab("factory")] };
    // After a restart the shared store still holds the id: the renamed Space is found, not a second one.
    expect(load([lookalike, renamed], [], store).findRigSpace("factory", "ai-dev")).toBe(renamed);
    // Another machine's rig of the same name has its own entry.
    expect(load([lookalike, renamed], [], store).findRigSpace("factory", null)).toBeNull();
    // Closed: found again by the tab rule.
    expect(load([lookalike], [], store).findRigSpace("factory", "ai-dev")).toBe(lookalike);
  });

  it("renames a Space still called just 'factory' once, and leaves a name the person chose", () => {
    const legacy: Space = { id: "s1", name: "factory", named: true, machine: null, tabs: [tab("factory")] };
    const { syncRigSpaceName, rigSpaceName, runs } = load([legacy]);
    const renamed = new Set<string>();
    expect(syncRigSpaceName(legacy, factory, renamed)).toBe(true);
    expect(syncRigSpaceName(legacy, factory, renamed)).toBe(false);
    expect(runs).toEqual([{ command: "space.rename", args: { id: "s1", name: rigSpaceName(factory) } }]);

    const chosen: Space = { ...legacy, id: "s2", name: "my crossplane work" };
    expect(syncRigSpaceName(chosen, factory, new Set())).toBe(false);
    const current: Space = { ...legacy, id: "s3", name: rigSpaceName(factory) };
    expect(syncRigSpaceName(current, factory, new Set())).toBe(false);
    expect(runs).toHaveLength(1);
  });
});

describe("mods that look up a rig's Space use the same rule", () => {
  for (const mod of ["openrig-inbox", "openrig-space-picker"]) {
    it(`${mod} matches by the rig's tab, not the visible name`, () => {
      const src = readFileSync(join(MODS, mod, "main.js"), "utf8");
      const fn = src.slice(src.indexOf("function isRigSpace("), src.indexOf("\n}\n", src.indexOf("function isRigSpace(")) + 2);
      const store: Record<string, unknown> = {};
      let open: Space[] = [];
      const isRigSpace = new Function("shared", "spaces", `${fn}; return isRigSpace;`)((k: string) => store[k], () => open);
      const renamed: Space = { id: "s1", name: "proj · factory", named: true, machine: null, tabs: [tab("factory")] };
      expect(isRigSpace(renamed, "factory", null)).toBe(true);
      expect(isRigSpace({ ...renamed, tabs: [tab("1", false)] }, "factory", null)).toBe(false);
      // Once the top bar recorded the rig's Space id, that Space is the rig's whatever its tabs are called, and no other.
      const retabbed = { ...renamed, tabs: [tab("my stuff")] };
      const other: Space = { id: "s2", name: "factory", named: true, machine: null, tabs: [tab("factory")] };
      open = [retabbed, other];
      store["openrig.rigSpaces"] = { "|factory": "s1" };
      expect(isRigSpace(retabbed, "factory", null)).toBe(true);
      expect(isRigSpace(other, "factory", null)).toBe(false);
      // A recorded Space that was closed no longer counts: back to the tab rule.
      open = [other];
      expect(isRigSpace(other, "factory", null)).toBe(true);
      expect(src).not.toMatch(/\.name === (seatObj\.rigName|rig\.name) &&/);
    });
  }
});

describe("seats that come up after their rig's Space was made", () => {
  const space: Space = { id: "s1", name: "x · openrig-space-names", named: true, machine: "ai-dev", tabs: [tab("openrig-space-names")] };
  const rig = {
    name: "openrig-space-names",
    seats: [
      { logicalId: "dev.build", alive: true, herdrAddress: "ai-dev/t46" },
      { logicalId: "dev.review", alive: true, herdrAddress: "ai-dev/t48" },
      { logicalId: "dev.qa", alive: false, herdrAddress: "ai-dev/t50" },
    ],
  };

  it("adds a viewer pane, named after the seat, for each live seat without one, once", async () => {
    const k = load([space], [{ pane: "p1", tab: "t-openrig-space-names", name: "dev.build" }]);
    const added = new Set<string>();
    expect(await k.addMissingSeatPanes(space, rig, "ai-dev", { added })).toBe(1);
    const split = k.dos.find((a) => a[1] === "pane.split")!;
    expect(split).toEqual(["do", "pane.split", "--direction", "right", "--pane", "p1", "--argv", JSON.stringify(["hc", "attach", "--history", "200", "t48"])]);
    expect(k.dos).toContainEqual(["do", "pane.rename", "--pane", "p100", "--name", "dev.review"]);
    // Asked once: a pane the person closes isn't brought back, and a poll during the add doesn't send it twice.
    expect(await k.addMissingSeatPanes(space, rig, "ai-dev", { added })).toBe(0);
    expect(k.dos.filter((a) => a[1] === "pane.split")).toHaveLength(1);
    expect(k.dos.some((a) => /kill|close/.test(a[1]))).toBe(false);
  });

  it("never adds panes into a Space without the rig's own tab (one the person made and named like the rig)", async () => {
    const personal: Space = { id: "s9", name: "openrig-space-names", named: true, machine: "ai-dev", tabs: [tab("1", false)] };
    const k = load([personal], [{ pane: "p9", tab: "t-1", name: "" }]);
    expect(k.findRigSpace("openrig-space-names", "ai-dev")).toBe(personal);
    expect(await k.addMissingSeatPanes(personal, rig, "ai-dev", { added: new Set() })).toBe(0);
    expect(k.dos).toEqual([]);
  });

  it("gives a restarted seat (new terminal) a pane again, but not a seat whose pane was already asked for", async () => {
    const k = load([space], [{ pane: "p1", tab: "t-openrig-space-names", name: "dev.build" }]);
    const added = new Set<string>();
    await k.addMissingSeatPanes(space, rig, "ai-dev", { added });
    const restarted = { ...rig, seats: [rig.seats[0], { ...rig.seats[1], herdrAddress: "ai-dev/t52" }] };
    expect(await k.addMissingSeatPanes(space, restarted, "ai-dev", { added })).toBe(1);
    expect(k.dos.filter((a) => a[1] === "pane.split").map((a) => JSON.parse(a[7]).at(-1))).toEqual(["t48", "t52"]);
  });

  it("keeps the panes already asked for across a restart, so a pane the person closed stays closed", async () => {
    const store: Record<string, unknown> = {};
    const live = [{ pane: "p1", tab: "t-openrig-space-names", name: "dev.build" }];
    const before = load([space], live, store);
    const added = before.loadAskedPanes();
    expect(await before.addMissingSeatPanes(space, rig, "ai-dev", { added })).toBe(1);
    before.saveAskedPanes(added);
    // The person closes dev.review's pane, then restarts the app: the store is read back and it isn't reopened.
    const after = load([space], live, store);
    expect(await after.addMissingSeatPanes(space, rig, "ai-dev", { added: after.loadAskedPanes() })).toBe(0);
    expect(after.dos).toEqual([]);
  });

  it("adds panes to the rig's recorded Space after its rig tab was renamed, never to a Space the person made", async () => {
    const store: Record<string, unknown> = { "openrig.rigSpaces": { "ai-dev|openrig-space-names": "s1" } };
    const retabbed: Space = { ...space, tabs: [{ id: "t-openrig-space-names", name: "my seats", named: true }] };
    const k = load([retabbed], [{ pane: "p1", tab: "t-openrig-space-names", name: "dev.build" }], store);
    expect(await k.addMissingSeatPanes(retabbed, rig, "ai-dev", { added: new Set() })).toBe(1);
    const personal: Space = { ...retabbed, id: "s9" };
    expect(await load([personal], [{ pane: "p1", tab: "t-openrig-space-names", name: "dev.build" }], store)
      .addMissingSeatPanes(personal, rig, "ai-dev", { added: new Set() })).toBe(0);
  });

  it("does nothing when every live seat already has a pane", async () => {
    const k = load([space], [
      { pane: "p1", tab: "t-openrig-space-names", name: "dev.build" },
      { pane: "p2", tab: "t-openrig-space-names", name: "other", title: "dev.review" },
    ]);
    expect(await k.addMissingSeatPanes(space, rig, "ai-dev", { added: new Set() })).toBe(0);
    expect(k.dos).toEqual([]);
  });
});

describe("a stopped team doesn't leave an empty Space", () => {
  const sp: Space = { id: "s1", name: "proj · factory", named: true, machine: null, tabs: [tab("factory")] };
  // Seats as the bridge gives them: `running` is the daemon's word; herdrAddress comes from the app's terminal list.
  const seat = (sessionName: string, herdrAddress: string | null, running: boolean) => ({ sessionName, herdrAddress, running, alive: running });
  const rigWith = (...seats: ReturnType<typeof seat>[]) => ({ name: "factory", seats });
  const snap = (rigs: unknown[], complete = true) => ({ connected: true, rigsComplete: complete, rigs });

  function setup(livePanes: Pane[]) {
    const store: Record<string, unknown> = {};
    const k = load([sp], livePanes, store);
    k.recordSeatPane("p1", "s1", "factory", null, "t10", "dev-build@factory");
    k.recordSeatPane("p2", "s1", "factory", null, "t11", "dev-qa@factory");
    return { k, store, since: new Map<string, number>() };
  }
  const viewers = [{ pane: "p1", tab: "t-factory", name: "dev.build" }, { pane: "p2", tab: "t-factory", name: "dev.qa" }];

  it("closes the whole Space once every pane in it is a viewer OpenRig made for a seat that ended", () => {
    const { k, store, since } = setup(viewers);
    store["openrig.rigSpaces"] = { "|factory": "s1" };
    // Rig deleted: gone from a complete read. Nothing happens inside the grace period.
    expect(k.closeEndedSeatPanes(snap([]), null, since, 1000)).toEqual({ panes: [], spaces: [] });
    const done = k.closeEndedSeatPanes(snap([]), null, since, 1000 + k.ENDED_GRACE_MS);
    expect(done.spaces).toEqual(["s1"]);
    expect(k.runs).toEqual([{ command: "space.close", args: { id: "s1", confirmed: true } }]);
    expect(store["openrig.seatViewerPanes"]).toEqual({});
    expect(store["openrig.rigSpaces"]).toEqual({});
  });

  it("closes only the ended viewers in a Space that also holds the person's own pane", () => {
    const { k, since } = setup([...viewers, { pane: "mine", tab: "t-factory", name: "" }]);
    const stopped = rigWith(seat("dev-build@factory", null, false), seat("dev-qa@factory", null, false));
    k.closeEndedSeatPanes(snap([stopped]), null, since, 0);
    k.closeEndedSeatPanes(snap([stopped]), null, since, k.ENDED_GRACE_MS);
    expect(k.runs).toEqual([{ command: "pane.close", args: { pane: "p1" } }, { command: "pane.close", args: { pane: "p2" } }]);
  });

  it("closes the viewer of a seat whose terminal is gone, keeps a live one, and forgives a seat that came back", () => {
    const { k, since } = setup(viewers);
    // dev-build relaunched on t20; dev-qa briefly reads as not running, then running again.
    k.closeEndedSeatPanes(snap([rigWith(seat("dev-build@factory", "t20", true), seat("dev-qa@factory", "t11", false))]), null, since, 0);
    k.closeEndedSeatPanes(snap([rigWith(seat("dev-build@factory", "t20", true), seat("dev-qa@factory", "t11", true))]), null, since, 5000);
    const done = k.closeEndedSeatPanes(snap([rigWith(seat("dev-build@factory", "t20", true), seat("dev-qa@factory", "t11", true))]), null, since, k.ENDED_GRACE_MS);
    expect(done.panes).toEqual(["p1"]);
    expect(k.runs).toEqual([{ command: "pane.close", args: { pane: "p1" } }]);
  });

  it("does nothing on an incomplete or failed read, for another machine, or for panes it didn't make", () => {
    const { k, since } = setup([...viewers, { pane: "mine", tab: "t-factory", name: "dev.build" }]);
    for (const t of [0, k.ENDED_GRACE_MS * 2]) {
      k.closeEndedSeatPanes(snap([], false), null, since, t);
      k.closeEndedSeatPanes({ connected: false, rigs: [] }, null, since, t);
      k.closeEndedSeatPanes(snap([]), "ai-dev", since, t);
    }
    expect(k.runs).toEqual([]);
  });

  it("never closes a running seat's viewer while the app can't see herdr-core (no terminal addresses at all)", () => {
    const { k, since } = setup(viewers);
    const blind = snap([rigWith(seat("dev-build@factory", null, true), seat("dev-qa@factory", null, true))]);
    for (const t of [0, k.ENDED_GRACE_MS, k.ENDED_GRACE_MS * 10]) k.closeEndedSeatPanes(blind, null, since, t);
    expect(k.runs).toEqual([]);
  });

  it("forgets a viewer the person already closed", () => {
    const { k, store, since } = setup([viewers[0]]);
    k.closeEndedSeatPanes(snap([rigWith(seat("dev-build@factory", "t10", true))]), null, since, 0);
    expect(Object.keys(store["openrig.seatViewerPanes"] as object)).toEqual(["p1"]);
  });
});
