// openrig-explorer's Projects and Feed helpers, taken from the mod's own source, fed the daemon's real shapes:
// GET /api/slices?filter=all ({slices, missions}) and the open rows of GET /api/queue/list.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SOURCE = readFileSync(join(import.meta.dirname, "..", "assets", "herdr-app", "mods", "openrig-explorer", "main.js"), "utf8");
const helpers = SOURCE.slice(SOURCE.indexOf("const OPEN_STATES"), SOURCE.indexOf("export default class OpenRigExplorer"));
const { groupMissions, sliceHolders, shortTime, feedEntries, LIFECYCLE_TYPES } = new Function(
  `${helpers}; return { groupMissions, sliceHolders, shortTime, feedEntries, LIFECYCLE_TYPES };`,
)();

const slice = (missionId: string, name: string, derivedState: string, lastActivityAt: string, qitemCount = 0) => ({
  name, missionId, displayName: name, status: "draft", rawStatus: "placeholder", derivedState, lastActivityAt, qitemCount,
});

describe("Explorer Projects", () => {
  it("groups slices under their missions, most recently active mission first", () => {
    const missions = {
      "multi-k8s-devbox": { authoredStatus: "planned" },
      "mysql-subscription": { authoredStatus: "planned" },
      "empty-mission": { authoredStatus: "planned" },
    };
    const slices = [
      slice("mysql-subscription", "01-add-mysql", "none", "2026-12-09T20:14:03.064Z", 6),
      slice("multi-k8s-devbox", "02-platform-config-exposure", "idle", "2026-12-09T22:16:32.280Z", 2),
      slice("multi-k8s-devbox", "01-devbox-toolchain", "in-progress", "2026-12-09T22:15:36.123Z", 1),
    ];
    const out = groupMissions(missions, slices, { "01-devbox-toolchain": ["qitem-a"] });
    expect(out.map((m: any) => m.id)).toEqual(["multi-k8s-devbox", "mysql-subscription", "empty-mission"]);
    expect(out[0].status).toBe("planned");
    expect(out[0].slices.map((s: any) => [s.name, s.work])).toEqual([
      ["01-devbox-toolchain", "in-progress"],
      ["02-platform-config-exposure", "idle"],
    ]);
    expect(out[0].slices[0].qitemIds).toEqual(["qitem-a"]);
    expect(out[2].slices).toEqual([]);
  });

  it("names who holds a slice from its rows that are still open", () => {
    const queue = [
      { qitemId: "qitem-a", state: "in-progress", destinationSession: "dev-build@factory" },
      { qitemId: "qitem-b", state: "done", destinationSession: "orch-lead@factory" },
      { qitemId: "qitem-c", state: "blocked", destinationSession: "dev-build@factory" },
    ];
    expect(sliceHolders({ qitemIds: ["qitem-a", "qitem-b", "qitem-c"] }, queue)).toEqual(["dev-build@factory"]);
    expect(sliceHolders({ qitemIds: ["qitem-b"] }, queue)).toEqual([]);
  });

  it("prints feed times compactly and leaves bad ones blank", () => {
    expect(shortTime("2026-12-09T23:01:47.394Z")).toMatch(/^12-(09|10) \d\d:\d\d$/);
    expect(shortTime("not a time")).toBe("");
  });
});

describe("Explorer Feed", () => {
  it("merges queue transitions and seat lifecycle events (GET /api/events/recent), newest first, named by seat and rig", () => {
    const snap = { rigs: [{ id: "rig-1", name: "factory" }], seats: [{ id: "node-2", sessionName: "dev-qa@factory" }] };
    const transitions = [{ transitionId: "t1", ts: "2026-12-09T22:00:00.000Z", summary: "Build it", change: "pending → in-progress", actorSession: "dev-build@factory", rig: "factory" }];
    const lifecycle = [
      { seq: 9, type: "seat.fresh_launched", rigId: "rig-1", nodeId: "node-1", sessionName: "dev-build@factory", createdAt: "2026-12-09 22:05:00" },
      { seq: 7, type: "session.stopped", rigId: "rig-1", nodeId: "node-2", createdAt: "2026-12-09 21:55:00" },
      { seq: 5, type: "rig.stopped", rigId: "rig-1", createdAt: "2026-12-09 21:50:00" },
    ];
    const out = feedEntries(transitions, lifecycle, snap);
    expect(out.map((e: any) => e.title)).toEqual(["dev-build@factory relaunched", "Build it", "dev-qa@factory stopped", "factory stopped"]);
    expect(out[0].at).toBe("2026-12-09T22:05:00Z");
    expect(out[2].sub).toEqual(["factory"]);
  });

  it("asks only for event types the daemon emits", () => {
    const types = readFileSync(join(import.meta.dirname, "..", "src", "domain", "types.ts"), "utf8");
    for (const t of LIFECYCLE_TYPES) expect(types).toContain(`type: "${t}"`);
  });
});
