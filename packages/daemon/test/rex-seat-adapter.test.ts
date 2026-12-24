import fs from "node:fs";
import path from "node:path";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { joinedTail, RexSeatAdapter, rexKey } from "../src/adapters/rex-seat-adapter.js";
import { RexRpcError } from "../src/adapters/rex-rpc.js";
import { RexSeatStore } from "../src/adapters/rex-seat-store.js";
import { rexSeatsSchema } from "../src/db/migrations/218_rex_seats.js";
import { rexSeatPanesSchema } from "../src/db/migrations/219_rex_seat_panes.js";
import { SeatStructuralActivityService } from "../src/domain/seat-structural-activity-service.js";
import { terminatePaneInPlace } from "../src/domain/pane-cutover.js";
import { resolveTerminalBackendMode } from "../src/domain/terminal-backend.js";
import { FakeRexRpc, type FakeRexBlock } from "./helpers/fake-rex-rpc.js";

const pipeDir = path.join(process.env.OPENRIG_HOME!, "run", "rex-launch");
let rpc: FakeRexRpc;
let db: Database.Database;
let adapter: RexSeatAdapter;
const environments: Promise<string>[] = [];

/** Take the environment as the terminal would: run its command, with a program that prints the variable instead of a shell. */
function runCommand(block: FakeRexBlock): void {
  const [file, ...args] = block.options.command as string[];
  environments.push(new Promise((resolve) => {
    const child = spawn(file!, [...args.slice(0, -1), "/usr/bin/true"], { env: { PATH: process.env.PATH, OPENRIG_LEFTOVER: "x" } });
    child.on("close", (code) => resolve(String(code)));
  }));
}
const makeAdapter = (launchTimeoutMs = 5_000) => new RexSeatAdapter({ rpc, store: new RexSeatStore(db), pipeDir, launchTimeoutMs });
const recordOf = (seat: string) => new RexSeatStore(db).find(seat)!;
const blockOf = (seat: string) => rpc.blocks.get(recordOf(seat).blockId)!;

/** Give each new terminal a real process, so ending it can be seen. */
const programs: ChildProcess[] = [];
function runReal(block: FakeRexBlock): void {
  runCommand(block);
  const program = spawn("sleep", ["60"], { stdio: "ignore", detached: true });
  programs.push(program);
  block.shellPid = program.pid!;
  block.foreground = { pid: program.pid!, name: "bash" };
}
const ended = (program: ChildProcess) => program.exitCode !== null || program.signalCode !== null;
afterEach(() => { for (const program of programs.splice(0)) if (!ended(program)) program.kill("SIGKILL"); });

beforeEach(() => {
  rpc = new FakeRexRpc();
  rpc.onStart = runCommand;
  db = new Database(":memory:");
  db.exec(rexSeatsSchema.sql);
  db.exec(rexSeatPanesSchema.sql);
  adapter = makeAdapter();
});

describe("choosing the backend", () => {
  it("takes the environment, then the setting, then where the seats are, then Rex", () => {
    expect(resolveTerminalBackendMode({ env: { OPENRIG_TERMINAL_BACKEND: "rex" } })).toBe("rex");
    expect(resolveTerminalBackendMode({ env: {}, configured: "rex" })).toBe("rex");
    expect(resolveTerminalBackendMode({ env: { OPENRIG_TERMINAL_BACKEND: "herdr-core" }, configured: "rex" })).toBe("herdr-core");
    expect(resolveTerminalBackendMode({ env: {}, configured: "tmux", inUse: "herdr-core" })).toBe("tmux");
    expect(resolveTerminalBackendMode({ env: {}, inUse: "herdr-core" })).toBe("herdr-core");
    expect(resolveTerminalBackendMode({ env: {} })).toBe(process.platform === "win32" ? "herdr-core" : "rex");
    expect(resolveTerminalBackendMode({ env: {}, hasExplicitTmuxTestStub: true, inUse: "rex" })).toBe("tmux");
  });
});

describe("starting seats", () => {
  it("starts Rex when needed, and fails with Rex's own reason when it can't", async () => {
    rpc.ensureServerRunning = async () => { throw new RexRpcError("unavailable", "Rex isn't installed on this machine"); };
    expect(await adapter.createSession("dev@app", "/work", {})).toMatchObject({ ok: false, message: "Rex isn't installed on this machine" });
    expect(rpc.calls).toEqual([]);
  });

  it("puts a rig's seats in one session named after it, a tab each, even when they start together", async () => {
    const results = await Promise.all(["dev-build@app", "dev-review@app", "ops@other"].map((seat) => adapter.createSession(seat, "/work", {})));
    expect(results).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
    expect([...rpc.sessions.values()].sort()).toEqual(["app", "other"]);
    expect([...rpc.blocks.values()].map((b) => [rpc.sessions.get(b.session), b.label]).sort())
      .toEqual([["app", "dev-build"], ["app", "dev-review"], ["other", "ops"]]);
    expect((await adapter.listSessions()).map((s) => s.name).sort()).toEqual(["dev-build@app", "dev-review@app", "ops@other"]);
  });

  it("never gives Rex the seat's environment, and leaves no pipe behind", async () => {
    expect(await adapter.createSession("dev@app", "/work", { OPENRIG_ACTIVITY_HOOK_TOKEN: "s3cret-token", OPENRIG_NODE_ID: "n1" })).toEqual({ ok: true });
    expect(JSON.stringify(rpc.calls)).not.toContain("s3cret-token");
    expect(JSON.stringify(db.prepare("SELECT * FROM rex_seats").all())).not.toContain("s3cret-token");
    expect(fs.readdirSync(pipeDir)).toEqual([]);
    expect(await adapter.getSessionEnv("dev@app", "OPENRIG_ACTIVITY_HOOK_TOKEN")).toBe("s3cret-token");
  });

  it("closes the terminal and says so when its shell never takes the environment", async () => {
    rpc.onStart = () => {};
    adapter = makeAdapter(100);
    const result = await adapter.createSession("dev@app", "/work", {});
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("didn't get its OpenRig environment") });
    expect(rpc.blocks.size).toBe(0);
    expect(rpc.sessions.size).toBe(0);
    expect(await adapter.hasSession("dev@app")).toBe(false);
  });

  it("refuses a second terminal for a running seat", async () => {
    await adapter.createSession("dev@app", "/work", {});
    expect(await adapter.createSession("dev@app", "/work", {})).toMatchObject({ ok: false, code: "duplicate_session" });
    expect(rpc.blocks.size).toBe(1);
  });

  it("refuses a seat with process limits, which Rex can't apply", async () => {
    adapter.seatProcessLimits = () => ({ memoryMax: "1G" }) as never;
    expect(await adapter.createSession("dev@app", "/work", { OPENRIG_NODE_ID: "n1" })).toMatchObject({ ok: false, code: "process_limits_unsupported" });
    expect(rpc.blocks.size).toBe(0);
  });
});

describe("a seat's life", () => {
  beforeEach(async () => { await adapter.createSession("dev@app", "/work", { OPENRIG_NODE_ID: "n1" }); });

  it("is found again by a new daemon, with its identity but not its secrets", async () => {
    const later = makeAdapter();
    expect(await later.probeSession("dev@app")).toEqual({ state: "present" });
    expect(await later.getSessionEnv("dev@app", "OPENRIG_NODE_ID")).toBe("n1");
    expect(await later.hasSessionEnvBatch("dev@app", ["OPENRIG_ACTIVITY_HOOK_TOKEN"])).toEqual({ OPENRIG_ACTIVITY_HOOK_TOKEN: null });
  });

  it("is absent once its program ended or its tab was closed, and unknown while Rex can't be read", async () => {
    const block = blockOf("dev@app");
    rpc.down = true;
    expect((await adapter.probeSession("dev@app")).state).toBe("transport_unavailable");
    expect(await adapter.isPaneDead(block.id)).toBe(false);
    rpc.down = false;
    block.exit = 0;
    expect(await adapter.probeSession("dev@app")).toEqual({ state: "absent" });
    expect(await adapter.isPaneDead(block.id)).toBe(true);
    block.exit = null;
    rpc.blocks.delete(block.id);
    expect(await adapter.probeSession("dev@app")).toEqual({ state: "absent" });
  });

  it("isn't the plain shell Rex puts in its tab after a restart; starting it again replaces that tab", async () => {
    const before = blockOf("dev@app").id;
    rpc.restart();
    expect(await adapter.probeSession("dev@app")).toEqual({ state: "absent" });
    expect(await adapter.sendText("dev@app", "hello")).toMatchObject({ ok: false, code: "session_not_found" });
    expect(rpc.blocks.get(before)!.typed).toEqual([]);
    expect(await adapter.createSession("dev@app", "/work", {})).toEqual({ ok: true });
    expect([...rpc.blocks.keys()]).toEqual([blockOf("dev@app").id]);
    expect(blockOf("dev@app").id).not.toBe(before);
  });

  it("keeps a restored tab someone is using", async () => {
    const before = blockOf("dev@app");
    rpc.restart();
    before.foreground = { pid: 2 ** 30 + 9999, name: "vim" };
    expect(await adapter.createSession("dev@app", "/work", {})).toEqual({ ok: true });
    expect(rpc.blocks.has(before.id)).toBe(true);
    expect(rpc.blocks.size).toBe(2);
  });

  it("is still found after its tab is moved to another session", async () => {
    rpc.sessions.set("session:person", "mine");
    blockOf("dev@app").session = "session:person";
    expect(await adapter.probeSession("dev@app")).toEqual({ state: "present" });
    expect(await adapter.sendKeys("dev@app", ["Enter"])).toEqual({ ok: true });
  });

  it("stops by closing its own terminal, and the session only when nothing else is in it", async () => {
    await adapter.createSession("ops@app", "/work", {});
    expect(await adapter.killSession("dev@app")).toEqual({ ok: true });
    expect([...rpc.blocks.values()].map((b) => b.label)).toEqual(["ops"]);
    expect(rpc.sessions.size).toBe(1);
    expect(await adapter.killSession("ops@app")).toEqual({ ok: true });
    expect(rpc.sessions.size).toBe(0);
    expect(await adapter.killSession("ops@app")).toMatchObject({ ok: false, code: "session_not_found" });
  });

  it("removes the tab an ended program left when the seat is stopped", async () => {
    blockOf("dev@app").exit = 1;
    expect(await adapter.killSession("dev@app")).toMatchObject({ ok: false, code: "session_not_found" });
    expect(rpc.blocks.size).toBe(0);
  });
});

describe("driving and reading", () => {
  beforeEach(async () => { await adapter.createSession("dev@app", "/work", {}); });

  it("pastes without submitting, and sends Enter only when asked", async () => {
    await adapter.sendText("dev@app", "line 1\nline 2");
    expect(blockOf("dev@app").typed).toEqual(["paste:line 1\nline 2"]);
    await adapter.sendKeys("dev@app", ["Enter"]);
    await adapter.sendText("dev@app", "1", undefined, { bracketed: false });
    expect(blockOf("dev@app").typed.slice(1)).toEqual(["key:enter", "write:1"]);
  });

  it("translates tmux key names, types plain text, and sends nothing when one key is unknown", async () => {
    await adapter.sendKeys("dev@app", ["Escape", "C-c", "BTab", "M-x", "y"]);
    expect(blockOf("dev@app").typed).toEqual(["key:escape", "key:ctrl+key_c", "key:shift+tab", "key:alt+key_x", "write:y"]);
    expect(await adapter.sendKeys("dev@app", ["Enter", "C-%"])).toMatchObject({ ok: false });
    expect(blockOf("dev@app").typed).toHaveLength(5);
    expect(rexKey("hello")).toBeNull();
  });

  it("reads the screen, and history above it only when asked", async () => {
    blockOf("dev@app").text = "old 1\nold 2\nrow 1  \nrow 2\nrow 3";
    expect(await adapter.capturePaneScreen("dev@app")).toBe("row 1\nrow 2\nrow 3");
    expect(await adapter.capturePaneContent("dev@app", 1)).toBe("old 2\nrow 1\nrow 2\nrow 3");
    expect(await adapter.capturePaneHistory("dev@app")).toBe("old 1\nold 2\nrow 1\nrow 2\nrow 3");
  });

  it("joins wrapped rows without reaching further up the history", async () => {
    Object.assign(blockOf("dev@app"), { text: "old\naaaa\nbb\n$ ", unwrapped: "old\naaaabb\n$ " });
    expect(await adapter.capturePaneScreen("dev@app", { joinWrappedLines: true })).toBe("aaaabb\n$");
    expect(joinedTail(["x"], ["a", "b", "x"])).toEqual(["x"]);
  });

  it("fetches only the end of a very long history", async () => {
    blockOf("dev@app").text = `${"é".repeat(400_000)}\n${Array.from({ length: 200_000 }, (_, i) => `line ${i}`).join("\n")}`;
    expect(await adapter.capturePaneScreen("dev@app")).toBe("line 199997\nline 199998\nline 199999");
    const read = rpc.calls.filter((c) => c.payload.method === "blob_read").map((c) => (c.payload.args as { offset: number }).offset);
    expect(Math.min(...read)).toBeGreaterThan(1_000_000);
  });

  it("reports the shell as the pane's process and the agent as its command", async () => {
    const block = blockOf("dev@app");
    block.foreground = { pid: 2 ** 30 + 777, name: "claude" };
    expect(await adapter.getPanePid(block.id)).toBe(block.shellPid);
    expect(await adapter.getPaneCommand("dev@app")).toBe("claude");
    expect(await adapter.readAllPaneProcesses()).toEqual(new Map([[recordOf("dev@app").pane, { pid: block.shellPid, command: "claude", dead: false }]]));
  });
});

describe("a tab closed with undo, which Rex hides while its agent still runs", () => {
  beforeEach(async () => {
    rpc.onStart = runReal;
    await adapter.createSession("dev@app", "/work", {});
    rpc.closeWithUndo(blockOf("dev@app").id);
  });

  it("reads as stopped, but its terminal isn't dead", async () => {
    expect(await adapter.probeSession("dev@app")).toEqual({ state: "absent" });
    expect(await adapter.isPaneDead(recordOf("dev@app").pane)).toBe(false);
    expect(ended(programs[0]!)).toBe(false);
  });

  it("starts the seat again only once that agent has ended, also in a daemon that started later", async () => {
    const later = makeAdapter();
    let running: boolean | undefined;
    rpc.onStart = (block) => { running = !ended(programs[0]!); runReal(block); };
    expect(await later.createSession("dev@app", "/work", {})).toEqual({ ok: true });
    expect(running).toBe(false);
    expect(programs.filter((program) => !ended(program))).toHaveLength(1);
  });

  it("ends that agent when the seat is stopped", async () => {
    expect(await adapter.killSession("dev@app")).toMatchObject({ ok: false, code: "session_not_found" });
    expect(ended(programs[0]!)).toBe(true);
    expect(recordOf("dev@app")).toBeNull();
  });

  it("starts nothing while Rex can't be reached", async () => {
    rpc.down = true;
    expect(await adapter.createSession("dev@app", "/work", {})).toMatchObject({ ok: false, code: "rex_unavailable" });
    expect(programs).toHaveLength(1);
    expect(recordOf("dev@app")).not.toBeNull();
  });

  it("is the running seat again when the person undoes the close", async () => {
    rpc.undo(recordOf("dev@app").blockId);
    expect(await adapter.probeSession("dev@app")).toEqual({ state: "present" });
    expect(await adapter.createSession("dev@app", "/work", {})).toMatchObject({ ok: false, code: "duplicate_session" });
  });

  it("never signals a later process that got the same pid", async () => {
    const record = recordOf("dev@app");
    new RexSeatStore(db).save({ ...record, root: { ...record.root!, start: "an earlier boot:1" } });
    expect(await adapter.createSession("dev@app", "/work", {})).toEqual({ ok: true });
    expect(ended(programs[0]!)).toBe(false);
  });
});

it.skipIf(process.platform === "win32")("never ends a program that only shares a terminal with the seat's", async () => {
  // In a terminal of its own: a program in front that the "seat" didn't start.
  const inTerminal = `
    import { spawn } from "node:child_process";
    import { endTerminalProcesses, processIdentity } from ${JSON.stringify(path.resolve(import.meta.dirname, "../src/adapters/rex-seat-process.ts"))};
    const other = spawn("sleep", ["60"], { stdio: "ignore" });
    const seat = spawn(process.execPath, ["-e", "process.on('SIGHUP', () => {}); process.stdout.write('up'); setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((resolve) => seat.stdout.once("data", resolve));
    await endTerminalProcesses(await processIdentity(seat.pid), 100);
    console.log("seat " + (await processIdentity(seat.pid) ? "runs" : "ended") + ", other " + (await processIdentity(other.pid) ? "runs" : "ended"));
    other.kill("SIGKILL");
    process.exit(0);`;
  const file = path.join(process.env.OPENRIG_HOME!, "shared-terminal.mts");
  fs.writeFileSync(file, inTerminal);
  const command = `${process.execPath} --import tsx ${file}`;
  const args = process.platform === "darwin" ? ["-q", "/dev/null", "/bin/sh", "-c", command] : ["-qec", command, "/dev/null"];
  const out = await new Promise<string>((resolve) => execFile("script", args, { cwd: path.resolve(import.meta.dirname, "..") }, (_err, stdout) => resolve(stdout)));
  expect(out).toContain("seat ended, other runs");
});

describe("replacing an agent in place", () => {
  const timing = { pollMs: 5, timeoutMs: 2_000, sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) };
  beforeEach(async () => {
    rpc.onStart = runReal;
    await adapter.createSession("dev@app", "/work", { OPENRIG_NODE_ID: "n1", OPENRIG_OCCUPANT_GENERATION: "g1", KEPT: "k", DROPPED: "d" });
  });
  const end = async (seat: string) => {
    const block = blockOf(seat);
    const result = await terminatePaneInPlace(Object.assign(adapter, { isPaneDead: async () => {
      if (ended(programs[0]!)) block.exit = 0;
      return block.exit !== null;
    } }), recordOf(seat).pane, timing);
    delete (adapter as { isPaneDead?: unknown }).isPaneDead;
    return result;
  };

  it("starts the next one in the same pane and tab, with the seat's environment, and closes the old terminal", async () => {
    const { pane, blockId } = recordOf("dev@app");
    const { window } = blockOf("dev@app");
    expect(await adapter.respawnPane(pane, "/bin/bash", { env: {} })).toMatchObject({ ok: false, code: "pane_active" });
    expect(await end("dev@app")).toMatchObject({ ok: true });
    expect(await adapter.probeSession("dev@app")).toEqual({ state: "present" });
    expect(await adapter.respawnPane(pane, "/bin/bash", { cwd: "/next", env: { OPENRIG_OCCUPANT_GENERATION: "g2" }, seatEnvironment: { remove: ["DROPPED"], set: { ADDED: "a" } } }))
      .toEqual({ ok: true });
    expect([...rpc.blocks.values()].map((block) => [block.window, block.options.cwd])).toEqual([[window, "/next"]]);
    expect(recordOf("dev@app")).toMatchObject({ seat: "dev@app", pane });
    expect(recordOf("dev@app").blockId).not.toBe(blockId);
    const env = await Promise.all(["KEPT", "DROPPED", "ADDED", "OPENRIG_OCCUPANT_GENERATION"].map((key) => adapter.getSessionEnv("dev@app", key)));
    expect(env).toEqual(["k", undefined, "a", "g2"]);
    expect(await makeAdapter().getSessionEnv("dev@app", "OPENRIG_OCCUPANT_GENERATION")).toBe("g2");
  });

  it("never starts one without the seat's environment", async () => {
    await end("dev@app");
    expect(await makeAdapter().respawnPane(recordOf("dev@app").pane, "/bin/bash")).toMatchObject({ ok: false, code: "seat_environment_unknown" });
    expect(programs).toHaveLength(1);
  });

  it("can be tried again after the new terminal failed to start", async () => {
    await end("dev@app");
    const { pane } = recordOf("dev@app");
    Object.assign(adapter, { launchTimeoutMs: 50 });
    rpc.onStart = () => { /* its shell never reads the environment */ };
    expect(await adapter.respawnPane(pane, "/bin/bash")).toMatchObject({ ok: false });
    Object.assign(adapter, { launchTimeoutMs: 5_000 });
    rpc.onStart = runReal;
    expect(await adapter.respawnPane(pane, "/bin/bash")).toEqual({ ok: true });
    expect(await adapter.getSessionEnv("dev@app", "KEPT")).toBe("k");
  });

  it("exchanges a staged successor with the seat, keeps each name's identity, and can undo it", async () => {
    await adapter.createSession("openrig-switch-1", "/work", { OPENRIG_NODE_ID: "n1", OPENRIG_SESSION_NAME: "dev@app", OPENRIG_OCCUPANT_GENERATION: "g2", OPENRIG_SEAT_LAUNCH_DIR: "/successor" });
    expect([...rpc.sessions.values()]).toEqual(["app"]);
    expect([...rpc.blocks.values()].map((block) => block.label)).toEqual(["dev", "dev (replacing)"]);
    const seat = recordOf("dev@app"), staged = recordOf("openrig-switch-1");
    const exchange = (canonicalPane: string, stagedPane: string) =>
      adapter.swapRuntimeSwitchPanes({ nodeId: "n1", canonicalSession: "dev@app", stagingSession: "openrig-switch-1", canonicalPane, stagedPane });
    expect(await exchange(staged.pane, seat.pane)).toMatchObject({ ok: false, code: "runtime_switch_target_changed" });
    expect(await exchange(seat.pane, staged.pane)).toEqual({ ok: true });
    expect(recordOf("dev@app")).toMatchObject({ pane: staged.pane, blockId: staged.blockId, root: staged.root, identity: seat.identity });
    expect(recordOf("openrig-switch-1")).toMatchObject({ pane: seat.pane, blockId: seat.blockId, root: seat.root });
    expect([...rpc.blocks.values()].map((block) => block.label)).toEqual(["dev (replacing)", "dev"]);
    // The switch copies the successor's folder values to the seat, reading them from the staging name after the exchange.
    expect(await adapter.getSessionEnv("openrig-switch-1", "OPENRIG_SEAT_LAUNCH_DIR")).toBe("/successor");
    // As recovery does it, in a daemon that started later.
    const later = makeAdapter();
    expect(await later.adoptRuntimeSwitchStaging({ nodeId: "n1", stagingSession: "openrig-switch-1", pane: seat.pane, generations: ["g2"] })).toEqual({ ok: true });
    expect(await exchange(staged.pane, seat.pane)).toEqual({ ok: true });
    expect(recordOf("dev@app")).toEqual(seat);
  });
});

it("reads what the agent in front says about itself, and nothing from one that has exited", async () => {
  await adapter.createSession("dev@app", "/work", {});
  const block = blockOf("dev@app");
  const status = async () => (await adapter.capturePanesContent(["dev@app"]))!.get("dev@app")!.agentStatus;
  expect(await status()).toBeNull();
  block.foreground = { pid: 2 ** 30 + 777, name: "claude" };
  block.status = [{ state: "blocked", kind: "permission", msg: "approve Bash: touch x", app: "claude", updated_at: "2026-12-24T12:00:00Z", owner: { pid: 2 ** 30 + 777, name: "claude" } }];
  expect(await status()).toMatchObject({ state: "blocked", kind: "permission", msg: "approve Bash: touch x" });
  const activity = new SeatStructuralActivityService(adapter);
  const seen = async () => { await activity.pollSeat("dev@app", await adapter.capturePanesContent(["dev@app"])); return activity.getStructuralActivity("dev@app"); };
  expect(await seen()).toMatchObject({ state: "attention", reason: "permission_prompt", evidence: "approve Bash: touch x" });
  expect((await adapter.readAllSessionWindows())!.get("dev@app")!.activity).toBe(Date.parse("2026-12-24T12:00:00Z") / 1000);
  block.status[0]!.state = "working";
  expect(await seen()).toMatchObject({ state: "agent_active", reason: "agent_reports_working" });
  expect((await adapter.readAllSessionWindows())!.get("dev@app")!.activity).toBeGreaterThan(Date.now() / 1000 - 5);
  block.status[0]!.state = "idle";
  expect(await seen()).toMatchObject({ state: "agent_idle" });
  block.foreground = { pid: block.shellPid, name: "bash" };
  expect(await status()).toBeNull();
  expect(await seen()).toMatchObject({ state: "unknown" });
  expect(await adapter.readAllSessionWindows()).toEqual(new Map());
});

it("closes its connection when the daemon stops", async () => {
  let closed = 0;
  rpc.close = () => { closed++; };
  await adapter.closeControlClient();
  expect(closed).toBe(1);
});
