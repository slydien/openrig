import { describe, expect, it } from "vitest";
import type { AgentActivity } from "../src/domain/types.js";
import { hookOrPaneActivity } from "../src/domain/node-inventory.js";
import { SeatStructuralActivityService, withAgentStatus } from "../src/domain/seat-structural-activity-service.js";
import type { PaneCapture, TmuxAdapter } from "../src/adapters/tmux.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { ANTIGRAVITY_ACTIVITY_RUNG_INVENTORY } from "../src/domain/activity-taxonomy.js";
import type { SeatAgentStatus } from "../src/domain/terminal-backend.js";

const HOOK_AT = "2026-12-24T15:20:24.113Z";
const AFTER = new Date("2026-12-24T15:20:25.000Z");
const BEFORE = new Date("2026-12-24T15:20:23.000Z");
const hook = (state: AgentActivity["state"]): AgentActivity =>
  ({ state, reason: "pre_tool_use", evidenceSource: "runtime_hook", sampledAt: HOOK_AT, eventAt: HOOK_AT, evidence: "PreToolUse" });
const blocked: SeatAgentStatus = { state: "blocked", kind: "permission", msg: "Approve Bash: ls", turn: 0 };

async function observed(agentStatus: SeatAgentStatus | null, startedAt: Date) {
  const service = new SeatStructuralActivityService({} as TmuxAdapter, { now: () => startedAt });
  const capture = { text: "some screen", capturedAt: startedAt, pane: { id: "%1", pid: 1 }, agentStatus } as PaneCapture;
  return service.pollSeat("dev@app", new Map([["dev@app", capture]]), "antigravity", null, startedAt);
}

describe("an agent's own status report", () => {
  it("replaces an older running hook when the agent waits for a person", async () => {
    expect(hookOrPaneActivity(hook("running"), await observed(blocked, AFTER))).toMatchObject({
      source: "pane", activity: { state: "needs_input", reason: "permission_prompt", evidence: "Approve Bash: ls" } });
  });

  it("gives way to a hook that came after it, and to a hook that already says a person is needed", async () => {
    expect(hookOrPaneActivity(hook("running"), await observed(blocked, BEFORE))?.source).toBe("hook");
    expect(hookOrPaneActivity(hook("needs_input"), await observed(blocked, AFTER))?.source).toBe("hook");
  });

  it("leaves a running hook alone when no agent reported, or it reports work", async () => {
    expect(hookOrPaneActivity(hook("running"), await observed(null, AFTER))?.source).toBe("hook");
    expect(hookOrPaneActivity(hook("running"), await observed({ state: "working", turn: 0 }, AFTER))?.source).toBe("hook");
  });

  it("decides over the screen, except for something an idle agent's screen shows a person", () => {
    const draft = { state: "attention", reason: "input_draft", evidence: "x" } as Parameters<typeof withAgentStatus>[0];
    const idle = { state: "agent_idle", reason: "idle_prompt", evidence: null } as Parameters<typeof withAgentStatus>[0];
    expect(withAgentStatus(idle, { state: "working", turn: 0 }).state).toBe("agent_active");
    expect(withAgentStatus(draft, { state: "idle", turn: 0 })).toBe(draft);
    expect(withAgentStatus(idle, { state: "error", turn: 0 })).toBe(idle);
    expect(withAgentStatus(idle, null)).toBe(idle);
  });

  it("counts as Antigravity waiting for a person until its next hook, and its screen alone doesn't", async () => {
    let now = Date.parse("2026-12-24T15:20:20.000Z");
    let frame: Awaited<ReturnType<typeof observed>> = null;
    const service = new SeatActivityService({ tmux: { readPaneLastActivity: async () => Math.floor(now / 1000) - 60 } as never,
      defaultWindowSeconds: 3, now: () => new Date(now), structuralActivity: { getStructuralActivity: () => frame } });
    service.declareRungInventory({ seatNodeId: "n1", sessionName: "dev@app" }, ANTIGRAVITY_ACTIVITY_RUNG_INVENTORY);
    const sweep = async () => { await service.pollSeat("dev@app"); return service.getSeatState("n1")!.needsInput; };
    now = AFTER.getTime();
    frame = { ...(await observed(blocked, AFTER))!, agentReportsBlocked: undefined };
    expect(await sweep()).toEqual({ count: 0, reason: null });
    frame = await observed(blocked, AFTER);
    expect(await sweep()).toEqual({ count: 1, reason: "permission_prompt" });
    now += 500;
    service.reportEvidence({ seatNodeId: "n1", sessionName: "dev@app", rung: "lifecycle-hooks", sourceId: "hooks", seq: 1,
      observedAt: new Date(now).toISOString(), activity: "working" });
    expect(service.getSeatState("n1")!.needsInput.count).toBe(0);
  });
});
