// `rig seat set-runtime` on herdr-core: the switch service, the real delivery guard and the real HerdrCoreAdapter, on
// a fake herdr-core. A seat is the terminal its labels name, so the exchange swaps the two terminals' session labels,
// retirement ends and removes the staging terminal, and recovery reads labels, never tmux.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { seatDeliveryGuardSchema } from "../src/db/migrations/087_seat_delivery_guard.js";
import { FakeHerdrCoreRpc } from "./helpers/fake-herdr-core-rpc.js";
import { HerdrCoreAdapter } from "../src/adapters/herdr-core-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { DefaultOccupantInvalidator } from "../src/domain/occupant-invalidator.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { SeatRuntimeSwitchService } from "../src/domain/seat-runtime-switch-service.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";

const SEAT = "orch-lead@factory";

describe("runtime switch on herdr-core", () => {
  let db: Database.Database;
  let home: string;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let queueRepo: QueueRepository;
  let rpc: FakeHerdrCoreRpc;
  let hc: HerdrCoreAdapter;
  let rebinds: Array<{ seat: string; from: string; to: string }>;
  let nodeId: string;
  let seatAddress: string;
  let clock: number;
  let onSleep: (() => void) | undefined;

  const adapter = (runtime: string): RuntimeAdapter => ({
    runtime,
    launchHarness: vi.fn(async () => ({ ok: true, resumeToken: "11111111-2222-4333-8444-555555555555", resumeType: "claude_id" })),
    checkReady: vi.fn(async () => ({ ready: true })),
    guidanceFileFor: () => ({ file: path.join(home, runtime, "AGENTS.md") }),
    prepareInput: () => async () => {},
    project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
    deliverStartup: vi.fn(async () => ({ delivered: [], failed: [] })),
  }) as unknown as RuntimeAdapter;

  const service = () => new SeatRuntimeSwitchService({
    db, rigRepo, sessionRegistry, discoveryRepo: new DiscoveryRepository(db), eventBus, tmuxAdapter: hc as unknown as TmuxAdapter, queueRepo,
    runtimeAdapters: { "claude-code": adapter("claude-code"), antigravity: adapter("antigravity") },
    occupantInvalidator: new DefaultOccupantInvalidator({ enforcer: { invalidateOccupant: vi.fn() }, contextUsage: { invalidateOccupantSidecar: vi.fn() }, queue: queueRepo }),
    activityOracle: { declareOccupantSwap: vi.fn() }, openrigHome: home, readinessTimeoutMs: 1000, confirmPollMs: 1000,
    sleep: async (ms) => { clock += ms; onSleep?.(); }, now: () => new Date(clock),
  });

  const switchRow = () => db.prepare("SELECT * FROM seat_runtime_switches ORDER BY created_at DESC LIMIT 1").get() as
    { id: string; phase: string; staging_session: string; successor_pane: string | null; predecessor_pane: string; successor_generation: string;
      committed_at: string | null; outcome: string | null; attention: string | null } | undefined;
  const live = () => [...rpc.terminals.values()].filter((t) => t.state === "live");
  const labelled = (name: string) => live().filter((t) => t.labels["openrig.seat"] === name);

  /** The staged successor confirms the handover once it has been typed into its terminal. */
  const successorConfirms = (svc: SeatRuntimeSwitchService) => {
    onSleep = () => {
      const row = switchRow();
      if (row?.phase !== "preparing" || !row.successor_pane) return;
      if (!rpc.sends.some((s) => s.terminal === row.successor_pane && s.text.includes("--confirm"))) return;
      svc.confirm({ seatRef: SEAT, switchId: row.id, note: "I'll pick up the crossplane QA first", actorSession: SEAT, generation: row.successor_generation });
    };
  };

  beforeEach(async () => {
    db = createFullTestDb();
    db.exec(outboxEntriesSchema.sql); db.exec(seatDeliveryGuardSchema.sql);
    home = fs.mkdtempSync(path.join(os.tmpdir(), "hc-runtime-switch-"));
    rigRepo = new RigRepository(db);
    sessionRegistry = new SessionRegistry(db);
    eventBus = new EventBus(db);
    queueRepo = new QueueRepository(db, eventBus, { validateRig: () => true, resolveOccupantGeneration: (name) => sessionRegistry.currentOccupantGenerationForSession(name) });
    rpc = new FakeHerdrCoreRpc();
    rpc.shellForeground = true;
    rebinds = [];
    hc = new HerdrCoreAdapter({ rpc, daemonInstance: "inst", onTerminalRebound: (seat, from, to) => rebinds.push({ seat, from, to }) });
    hc.deliveryGuard = new SeatDeliveryGuard(db, (target) => resolveGuardTarget(db, target));
    clock = Date.parse("2026-12-10T08:00:00Z");
    onSleep = undefined;

    const rig = rigRepo.createRig("factory");
    const node = rigRepo.addNode(rig.id, "orch.lead", { runtime: "antigravity", cwd: "/project" });
    nodeId = node.id;
    const session = sessionRegistry.registerSession(node.id, SEAT);
    sessionRegistry.updateStatus(session.id, "running");
    const generation = sessionRegistry.currentOccupantTenure(node.id)!.generationUuid;
    // The Antigravity seat, as a herdr-core launch leaves it.
    await hc.createSession(SEAT, "/project", { OPENRIG_NODE_ID: node.id, OPENRIG_RUNTIME: "antigravity", OPENRIG_OCCUPANT_GENERATION: generation });
    seatAddress = (await hc.resolveTerminalAddress(SEAT))!;
    sessionRegistry.updateBinding(node.id, { tmuxSession: SEAT, tmuxPane: seatAddress });
  });
  afterEach(() => { db?.close(); if (home) fs.rmSync(home, { recursive: true, force: true }); });

  it("moves an Antigravity seat to Claude Code: the staged terminal takes the seat's name and the predecessor is retired", async () => {
    const svc = service();
    successorConfirms(svc);
    const result = await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Antigravity quota out" });
    expect(result).toMatchObject({ ok: true, changed: true, recoveryPending: false });

    const row = switchRow()!;
    expect(row).toMatchObject({ phase: "finished", attention: null, predecessor_pane: seatAddress });
    const successor = row.successor_pane!;
    expect(successor).not.toBe(seatAddress);
    // The predecessor's terminal was ended and removed; only the successor is left, under the seat's name.
    expect(rpc.terminals.has(seatAddress)).toBe(false);
    expect(labelled(SEAT).map((t) => t.address)).toEqual([successor]);
    expect(labelled(row.staging_session)).toEqual([]);
    expect(rpc.terminals.get(successor)!.labels).toMatchObject({
      "openrig.seat": SEAT, "openrig.opt.rigged_session_name": SEAT, "openrig.runtime": "claude-code", "openrig.generation": row.successor_generation,
    });
    expect(await hc.resolveTerminalAddress(SEAT)).toBe(successor);
    // herdr-app's viewer follows the seat to its new terminal; the binding names it.
    expect(rebinds).toEqual([{ seat: SEAT, from: seatAddress, to: successor }]);
    expect(sessionRegistry.getBindingForNode(nodeId)?.tmuxPane).toBe(successor);
    expect((db.prepare("SELECT runtime FROM nodes WHERE id = ?").get(nodeId) as { runtime: string }).runtime).toBe("claude-code");
    // The successor was told it holds the seat, in its own terminal.
    expect(rpc.sends.some((s) => s.terminal === successor && s.text.includes("You now hold"))).toBe(true);
  });

  it("an unconfirmed successor is retired and the Antigravity occupant keeps the seat", async () => {
    const svc = service();
    const result = await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Antigravity quota out", confirmTimeoutMs: 3000 });
    expect(result).toMatchObject({ ok: false, committed: false });
    expect(result).not.toHaveProperty("recoveryPending");
    const row = switchRow()!;
    expect(row).toMatchObject({ phase: "abandoned", attention: null });
    expect(rpc.terminals.has(row.successor_pane!)).toBe(false);
    expect(labelled(SEAT).map((t) => t.address)).toEqual([seatAddress]);
    expect(rpc.terminals.get(seatAddress)!.labels["openrig.runtime"]).toBe("antigravity");
    expect(rebinds).toEqual([]);
  });

  it("recover after a daemon restart retires a staged successor that was left behind, by its labels", async () => {
    const svc = service();
    // The switch stops after staging, as one does when the daemon goes down mid-way.
    onSleep = () => { throw new Error("daemon stopped"); };
    await expect(svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Antigravity quota out" })).rejects.toThrow("daemon stopped");
    const row = switchRow()!;
    expect(row.phase).toBe("preparing");
    expect(labelled(row.staging_session).map((t) => t.address)).toEqual([row.successor_pane]);

    // A fresh adapter and guard: nothing in memory, only herdr-core's labels and the switch record.
    hc = new HerdrCoreAdapter({ rpc, daemonInstance: "inst" });
    hc.deliveryGuard = new SeatDeliveryGuard(db, (target) => resolveGuardTarget(db, target));
    onSleep = undefined;
    const recovered = await service().recover(nodeId);
    expect(recovered).toMatchObject({ ok: true, switchId: row.id });
    expect(switchRow()).toMatchObject({ phase: "abandoned", attention: null });
    expect(rpc.terminals.has(row.successor_pane!)).toBe(false);
    expect(labelled(SEAT).map((t) => t.address)).toEqual([seatAddress]);
  });

  it("recover after a restart between the exchange and the commit puts the Antigravity occupant back and retires the successor", async () => {
    const svc = service();
    successorConfirms(svc);
    // The daemon stops right after the exchange, before the commit.
    const exchange = hc.swapRuntimeSwitchPanes.bind(hc);
    hc.swapRuntimeSwitchPanes = async (input) => { await exchange(input); throw new Error("daemon stopped"); };
    await expect(svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Antigravity quota out" })).rejects.toThrow("daemon stopped");
    const row = switchRow()!;
    expect(row).toMatchObject({ phase: "confirmed", committed_at: null });
    const successor = row.successor_pane!;
    // Exchanged: the seat's name labels the successor; the staging name labels the predecessor, with the successor's
    // generation (session labels follow the name), which is what recover adopts it by.
    expect(labelled(SEAT).map((t) => t.address)).toEqual([successor]);
    expect(labelled(row.staging_session).map((t) => t.address)).toEqual([seatAddress]);
    expect(rpc.terminals.get(seatAddress)!.labels["openrig.generation"]).toBe(row.successor_generation);

    // A fresh adapter and guard on the same core: only labels and the switch record are left.
    hc = new HerdrCoreAdapter({ rpc, daemonInstance: "inst", onTerminalRebound: (seat, from, to) => rebinds.push({ seat, from, to }) });
    hc.deliveryGuard = new SeatDeliveryGuard(db, (target) => resolveGuardTarget(db, target));
    onSleep = undefined;
    expect(await service().recover(nodeId)).toMatchObject({ ok: true, switchId: row.id });
    expect(switchRow()).toMatchObject({ phase: "abandoned", attention: null, committed_at: null });
    expect(rpc.terminals.has(successor)).toBe(false);
    expect(labelled(SEAT).map((t) => t.address)).toEqual([seatAddress]);
    expect(rpc.terminals.get(seatAddress)!.labels).toMatchObject({ "openrig.runtime": "antigravity", "openrig.generation": sessionRegistry.currentOccupantTenure(nodeId)!.generationUuid });
    expect(await hc.resolveTerminalAddress(SEAT)).toBe(seatAddress);
    expect(rebinds.at(-1)).toEqual({ seat: SEAT, from: successor, to: seatAddress });
    expect((db.prepare("SELECT runtime FROM nodes WHERE id = ?").get(nodeId) as { runtime: string }).runtime).toBe("antigravity");
  });

  it("recover clears an abandoned switch whose staging terminal was already removed by hand", async () => {
    const svc = service();
    await svc.setRuntime({ seatRef: SEAT, runtime: "claude-code", reason: "Antigravity quota out", confirmTimeoutMs: 3000 });
    const row = switchRow()!;
    // As the operator's attempt left it: abandoned, with attention, and the staging terminal killed and removed by hand.
    db.prepare("UPDATE seat_runtime_switches SET attention = 'The staged successor couldn''t be retired' WHERE id = ?").run(row.id);
    expect(await service().recover(nodeId)).toMatchObject({ ok: true, switchId: row.id });
    expect(switchRow()).toMatchObject({ phase: "abandoned", attention: null });
    expect(await service().recover(nodeId)).toMatchObject({ ok: true, switchId: null });
  });
});

describe("HerdrCoreAdapter runtime-switch exchange", () => {
  const guardOwning = (nodeId: string) => ({
    ownsLifecycle: (id: string) => id === nodeId, noteFreshLifecyclePane: () => {}, maybeTarget: () => null, checkInput: () => {},
    attachInputInspection: () => {},
  }) as unknown as SeatDeliveryGuard;

  const setup = async () => {
    const rpc = new FakeHerdrCoreRpc();
    const rebinds: Array<{ seat: string; from: string; to: string }> = [];
    const hc = new HerdrCoreAdapter({ rpc, daemonInstance: "inst", onTerminalRebound: (seat, from, to) => rebinds.push({ seat, from, to }) });
    hc.deliveryGuard = guardOwning("n1");
    await hc.createSession(SEAT, "/p", { OPENRIG_NODE_ID: "n1", OPENRIG_RUNTIME: "antigravity", OPENRIG_OCCUPANT_GENERATION: "g1" });
    await hc.createSession("openrig-switch-x", "/p", { OPENRIG_NODE_ID: "n1", OPENRIG_RUNTIME: "claude-code", OPENRIG_OCCUPANT_GENERATION: "g2" });
    return { rpc, hc, rebinds };
  };
  const swap = (hc: HerdrCoreAdapter, canonicalPane: string, stagedPane: string) =>
    hc.swapRuntimeSwitchPanes({ nodeId: "n1", stagingSession: "openrig-switch-x", canonicalSession: SEAT, canonicalPane, stagedPane });

  it("swaps the session labels, and the reverse call undoes it", async () => {
    const { rpc, hc, rebinds } = await setup();
    expect(await swap(hc, "t1", "t2")).toEqual({ ok: true });
    expect(await hc.resolveTerminalAddress(SEAT)).toBe("t2");
    expect(await hc.resolveTerminalAddress("openrig-switch-x")).toBe("t1");
    // Session labels follow the name, as a tmux session's environment stays with the session.
    expect(rpc.terminals.get("t2")!.labels).toMatchObject({ "openrig.seat": SEAT, "openrig.generation": "g1", "openrig.runtime": "antigravity" });
    expect(rpc.terminals.get("t1")!.labels).toMatchObject({ "openrig.seat": "openrig-switch-x", "openrig.generation": "g2", "openrig.runtime": "claude-code" });
    expect(await swap(hc, "t2", "t1")).toEqual({ ok: true });
    expect(await hc.resolveTerminalAddress(SEAT)).toBe("t1");
    expect(rpc.terminals.get("t1")!.labels).toMatchObject({ "openrig.seat": SEAT, "openrig.generation": "g1" });
    expect(rebinds).toEqual([{ seat: SEAT, from: "t1", to: "t2" }, { seat: SEAT, from: "t2", to: "t1" }]);
  });

  it("refuses a staging terminal this lease didn't create, and a terminal that changed", async () => {
    const { rpc, hc } = await setup();
    expect(await swap(hc, "t1", "t9")).toMatchObject({ ok: false, code: "runtime_switch_target_changed", message: expect.stringMatching(/its own staging terminal/) });
    rpc.terminals.get("t1")!.labels["openrig.seat"] = "someone-else";
    expect(await swap(hc, "t1", "t2")).toMatchObject({ ok: false, message: expect.stringMatching(/changed; nothing was exchanged/) });
    expect(rpc.terminals.get("t2")!.labels["openrig.seat"]).toBe("openrig-switch-x");
  });

  it("undoes the first relabel when the second fails, so the seat keeps its terminal", async () => {
    const { rpc, hc, rebinds } = await setup();
    rpc.failLabelOn = "t2";
    expect(await swap(hc, "t1", "t2")).toMatchObject({ ok: false, message: expect.stringMatching(/nothing was exchanged/) });
    expect(rpc.terminals.get("t1")!.labels).toMatchObject({ "openrig.seat": SEAT, "openrig.generation": "g1", "openrig.runtime": "antigravity" });
    rpc.failLabelOn = null;
    expect(await hc.resolveTerminalAddress(SEAT)).toBe("t1");
    expect(rebinds).toEqual([]);
  });

  it("a relabel that times out after landing finishes the exchange instead of undoing it, so one terminal holds the seat", async () => {
    const { rpc, hc, rebinds } = await setup();
    rpc.labelTimesOutAfterApplyingOn = "t2";
    expect(await swap(hc, "t1", "t2")).toEqual({ ok: true });
    rpc.labelTimesOutAfterApplyingOn = null;
    const holders = [...rpc.terminals.values()].filter((t) => t.labels["openrig.seat"] === SEAT).map((t) => t.address);
    expect(holders).toEqual(["t2"]);
    expect(await hc.resolveTerminalAddress(SEAT)).toBe("t2");
    expect(await hc.resolveTerminalAddress("openrig-switch-x")).toBe("t1");
    expect(rebinds).toEqual([{ seat: SEAT, from: "t1", to: "t2" }]);
  });

  it("adopts a staging terminal by its labels after a restart, and sets the seat's runtime labels after a commit", async () => {
    const { rpc } = await setup();
    const restarted = new HerdrCoreAdapter({ rpc, daemonInstance: "inst" });
    restarted.deliveryGuard = guardOwning("n1");
    expect(await restarted.listSessionWindows("openrig-switch-x")).toHaveLength(1);
    expect(await restarted.adoptRuntimeSwitchStaging({ nodeId: "n1", stagingSession: "openrig-switch-x", pane: "t2", generations: ["g9"] }))
      .toMatchObject({ ok: false });
    expect(await restarted.adoptRuntimeSwitchStaging({ nodeId: "n1", stagingSession: "openrig-switch-x", pane: "t2", generations: ["g2"] }))
      .toEqual({ ok: true });
    expect(await restarted.setRuntimeSwitchEnvironment(SEAT, "claude-code", "g2")).toEqual({ ok: true });
    expect(rpc.terminals.get("t1")!.labels).toMatchObject({ "openrig.runtime": "claude-code", "openrig.generation": "g2" });
    expect(await restarted.getSessionEnv(SEAT, "OPENRIG_RUNTIME")).toBe("claude-code");
  });
});
