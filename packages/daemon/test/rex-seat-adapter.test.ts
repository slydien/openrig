import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { joinedTail, RexSeatAdapter, rexKey } from "../src/adapters/rex-seat-adapter.js";
import { RexSeatStore } from "../src/adapters/rex-seat-store.js";
import { rexSeatsSchema } from "../src/db/migrations/218_rex_seats.js";
import { SeatHandoverService } from "../src/domain/seat-handover-service.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { SeatRuntimeSwitchService } from "../src/domain/seat-runtime-switch-service.js";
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
const blockOf = (seat: string) => rpc.blocks.get(new RexSeatStore(db).find(seat)!.blockId)!;

beforeEach(() => {
  rpc = new FakeRexRpc();
  rpc.onStart = runCommand;
  db = new Database(":memory:");
  db.exec(rexSeatsSchema.sql);
  adapter = makeAdapter();
});

describe("choosing the backend", () => {
  it("accepts rex from the environment or the setting, and herdr-core stays the default", () => {
    expect(resolveTerminalBackendMode({ env: { OPENRIG_TERMINAL_BACKEND: "rex" } })).toBe("rex");
    expect(resolveTerminalBackendMode({ env: {}, configured: "rex" })).toBe("rex");
    expect(resolveTerminalBackendMode({ env: { OPENRIG_TERMINAL_BACKEND: "herdr-core" }, configured: "rex" })).toBe("herdr-core");
    expect(resolveTerminalBackendMode({ env: {} })).toBe("herdr-core");
  });
});

describe("starting seats", () => {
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
    expect(await adapter.readAllPaneProcesses()).toEqual(new Map([[block.id, { pid: block.shellPid, command: "claude", dead: false }]]));
  });
});

describe("replacing an agent in place", () => {
  it("is refused before anything in the terminal is stopped", async () => {
    await adapter.createSession("dev@app", "/work", {});
    const block = blockOf("dev@app");
    const result = await terminatePaneInPlace(adapter, block.id, { pollMs: 1, timeoutMs: 5, sleep: async () => {} }, "Retiree", "dev@app", { runtime: "codex" });
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("isn't supported on the Rex terminal backend yet") });
    expect(await adapter.setRemainOnExit()).toMatchObject({ ok: false, code: "not_supported_on_rex" });
    expect(block.typed).toEqual([]);
    expect(await adapter.hasSession("dev@app")).toBe(true);
  });

  it("is refused by set-runtime, handover and restart before any of them plans or changes anything", async () => {
    const runtimeSwitch = Object.assign(Object.create(SeatRuntimeSwitchService.prototype) as SeatRuntimeSwitchService, { deps: { tmuxAdapter: adapter } });
    expect(await runtimeSwitch.setRuntime({ runtime: "codex", reason: "try" } as never)).toMatchObject({ ok: false, code: "runtime_switch_unsupported_backend" });
    const handover = Object.assign(Object.create(SeatHandoverService.prototype) as object, { tmuxAdapter: adapter }) as unknown as
      { handover(input: object): Promise<unknown> };
    for (const source of [undefined, "rebuild", "fork:abc"]) {
      for (const dryRun of [true, false]) {
        expect(await handover.handover({ seatRef: "dev@app", reason: "try", source, dryRun })).toMatchObject({ ok: false, code: "source_not_supported" });
      }
    }
    for (const runtime of ["codex", "claude-code"]) {
      const lifecycle = Object.assign(Object.create(SeatLifecycleService.prototype) as object, { tmuxAdapter: adapter,
        describe: () => ({ rigId: "r", nodeId: "n" }), rigRepo: { getRig: () => ({ nodes: [{ id: "n", runtime }] }) } }) as unknown as
        { inPlaceSeat(resolved: object, seatRef: string, runtime: string): Promise<unknown> };
      expect(await lifecycle.inPlaceSeat({}, "dev@app", runtime)).toMatchObject({ ok: false, code: "in_place_unsupported_backend" });
    }
    expect(rpc.calls).toEqual([]);
  });
});

it("closes its connection when the daemon stops", async () => {
  let closed = 0;
  rpc.close = () => { closed++; };
  await adapter.closeControlClient();
  expect(closed).toBe(1);
});
