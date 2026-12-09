// openrig-topbar's kernel-popup.js (cmd-k) as herdr-app runs it: its own source with the "herdr" module replaced by
// fakes that record overlays and shared state.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const MODS = join(import.meta.dirname, "..", "assets", "herdr-app", "mods");
const SOURCE = readFileSync(join(MODS, "openrig-topbar", "kernel-popup.js"), "utf8");

function load() {
  const shared = new Map<string, unknown>();
  const opened: any[] = [];
  const closed: string[] = [];
  const runs: { command: string; args?: unknown }[] = [];
  let nextId = 1;
  const body = `${SOURCE.replace(/^import .*$/gm, "").replace(/^export /gm, "")}
return { kernelSeats, popupLayout, popupOpen, showKernelPopup, closeKernelPopup, stepSeat };`;
  const api = new Function("closeOverlay", "openOverlay", "run", "setShared", "shared", body)(
    (id: string) => { closed.push(id); return null; },
    (spec: unknown) => { opened.push(spec); return `ov-${nextId++}`; },
    (command: string, args?: unknown) => { runs.push({ command, args }); return null; },
    (k: string, v: unknown) => { shared.set(k, v); return null; },
    (k: string) => shared.get(k) ?? null,
  );
  return { ...api, shared, opened, closed, runs };
}

const seat = (logicalId: string, extra: Record<string, unknown> = {}) => ({
  logicalId,
  sessionName: `${logicalId.replace(".", "-")}@kernel`,
  alive: true,
  herdrAddress: `ai-dev/t-${logicalId}`,
  runtime: "claude-code",
  ...extra,
});
const snap = {
  connected: true,
  rigs: [
    { name: "factory", seats: [seat("orch.lead")] },
    {
      name: "kernel",
      seats: [
        seat("queue.worker"),
        seat("advisor.lead"),
        seat("operator.agent"),
        seat("operator.human", { runtime: "terminal" }),
        seat("dead.seat", { alive: false }),
      ],
    },
  ],
};

describe("cmd-k kernel window", () => {
  it("lists the kernel's live agents from the daemon's seats, operator first", () => {
    const { kernelSeats } = load();
    expect(kernelSeats(snap, true).map((s: any) => s.logicalId)).toEqual(["operator.agent", "advisor.lead", "queue.worker"]);
    expect(kernelSeats(snap, false).map((s: any) => s.logicalId)).toContain("operator.human");
  });

  it("opens a window (not a Space) on the operator's own terminal with a tab per agent", () => {
    const k = load();
    expect(k.showKernelPopup(snap, true)).toEqual({ ok: true, seat: "operator-agent@kernel" });
    const spec = k.opened[0];
    expect(spec).toMatchObject({ kind: "window", key: "openrig-kernel" });
    const [tabs, term] = spec.layout.children;
    expect(tabs.content.mod).toBe("openrig-kernel-tabs");
    expect(tabs.content.props.selected).toBe("operator-agent@kernel");
    expect(tabs.content.props.seats.map((s: any) => s.logicalId)).toEqual(["operator.agent", "advisor.lead", "queue.worker"]);
    // The seat's own core terminal: typed to directly, not an `hc attach --observe` viewer.
    expect(term.content).toEqual({ terminal: "ai-dev/t-operator.agent" });
    expect(k.runs).toContainEqual({ command: "pane.focus", args: { terminal: "ai-dev/t-operator.agent" } });
    expect(k.popupOpen()).toMatchObject({ overlay: "ov-1", seat: "operator-agent@kernel" });
  });

  it("steps through agents with wrap-around and switches the same window in place", () => {
    const k = load();
    expect(k.stepSeat(snap, true, 1)).toBeNull();
    k.showKernelPopup(snap, true);
    expect(k.stepSeat(snap, true, 1)).toBe("advisor-lead@kernel");
    expect(k.stepSeat(snap, true, -1)).toBe("queue-worker@kernel");
    k.showKernelPopup(snap, true, "queue-worker@kernel");
    expect(k.opened[1].key).toBe("openrig-kernel");
    expect(k.opened[1].layout.children[1].content).toEqual({ terminal: "ai-dev/t-queue.worker" });
    expect(k.stepSeat(snap, true, 1)).toBe("operator-agent@kernel");
  });

  it("closes only the window, and reports when there is nothing to show", () => {
    const k = load();
    k.showKernelPopup(snap, true);
    k.closeKernelPopup();
    expect(k.closed).toEqual(["ov-1"]);
    expect(k.popupOpen()).toBeNull();
    expect(k.runs.some((r) => /kill|park/.test(r.command))).toBe(false);
    expect(k.showKernelPopup({ connected: true, rigs: [] }, true)).toEqual({ ok: false, error: "no_kernel_seats" });
    expect(k.showKernelPopup({ connected: false }, true)).toEqual({ ok: false, error: "offline" });
  });
});
