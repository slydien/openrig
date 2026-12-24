// The Rex seat backend against a real Rex server: its own, on the socket and state folder the test setup gives, never the
// person's (rex-rpc refuses that one in a test process). Skipped where Rex isn't installed.
import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import Database from "better-sqlite3";
import { afterAll, beforeAll, expect, describe, it } from "vitest";
import { RexRpcClient, rexServerEnvironment } from "../src/adapters/rex-rpc.js";
import { RexSeatAdapter } from "../src/adapters/rex-seat-adapter.js";
import { RexSeatStore } from "../src/adapters/rex-seat-store.js";
import { rexSeatsSchema } from "../src/db/migrations/218_rex_seats.js";
import { rexSeatPanesSchema } from "../src/db/migrations/219_rex_seat_panes.js";
import { terminatePaneInPlace } from "../src/domain/pane-cutover.js";
import { resolveRexBinary } from "../src/domain/terminal/rex-transport.js";

const rex = process.platform === "win32" ? null : resolveRexBinary(process.env);
const root = path.join(process.env.OPENRIG_HOME!, "rex-it");
const socket = path.join(process.env.OPENRIG_HOME!, "rex-it.sock");
const SECRET = "tok-7d1f0c2e";

describe.skipIf(!rex)("seats in a real Rex server", () => {
  let server: ChildProcess | undefined;
  const db = new Database(":memory:");
  const rpc = new RexRpcClient({ socketPath: socket });
  const adapter = new RexSeatAdapter({ rpc, store: new RexSeatStore(db), pipeDir: path.join(root, "pipes") });

  const until = async <T>(what: string, read: () => Promise<T | null | undefined | false>): Promise<T> => {
    for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
      const value = await read().catch(() => null);
      if (value) return value;
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  const screenShows = (text: string) => until(`"${text}" on screen`, async () => {
    const screen = await adapter.capturePaneScreen("dev@it");
    return screen?.includes(text) && screen;
  });
  const start = async () => {
    server = spawn(rex!, ["server", "run", "--listen", `unix://${socket}`, "--state-dir", path.join(root, "state"), "--config", path.join(root, "init.lua")],
      { stdio: "ignore", env: { ...rexServerEnvironment(process.env), OPENRIG_LEFTOVER: "from-the-server", SHELL: "/bin/bash", XDG_RUNTIME_DIR: path.join(root, "run") } });
    await until("the Rex server", () => rpc.instanceId());
  };
  const stop = async () => {
    const running = server;
    server = undefined;
    if (!running || running.exitCode !== null) return;
    await new Promise((resolve) => { running.once("exit", resolve); running.kill("SIGTERM"); });
  };
  const type = async (line: string) => {
    expect(await adapter.sendText("dev@it", line)).toEqual({ ok: true });
    expect(await adapter.sendKeys("dev@it", ["Enter"])).toEqual({ ok: true });
  };

  beforeAll(async () => {
    db.exec(rexSeatsSchema.sql);
    db.exec(rexSeatPanesSchema.sql);
    fs.mkdirSync(path.join(root, "run"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(root, "init.lua"), "");
    process.env.SHELL = "/bin/bash";
    await start();
  }, 20_000);
  afterAll(async () => { await adapter.closeControlClient(); await stop(); });

  it("starts a seat with its environment, drives it, reads it and stops it", async () => {
    expect(await adapter.createSession("dev@it", root, { SEAT_SECRET: SECRET, SEAT_TEXT: "it's\n\"two\" $lines", OPENRIG_NODE_ID: "n1" })).toEqual({ ok: true });
    await type("PS1='ready> '; clear");
    await screenShows("ready>");
    await type('echo "len=${#SEAT_SECRET} text=${#SEAT_TEXT} node=$OPENRIG_NODE_ID left=[$OPENRIG_LEFTOVER] resume=[$OSC7577_TOKEN] tmux=[$TMUX]"');
    await screenShows(`len=${SECRET.length} text=17 node=n1 left=[] resume=[] tmux=[]`);
    await type("printf 'w%.0s' $(seq 1 250); echo; seq 1 60000; echo done-$((1+1))");
    await screenShows("done-2");
    expect((await adapter.capturePaneScreen("dev@it"))!.split("\n").length).toBeLessThanOrEqual(120);
    expect(await adapter.capturePaneContent("dev@it", 500, { joinWrappedLines: true })).toContain("59500\n59501");
    await type("cat -v");
    await until("cat in front", async () => await adapter.getPaneCommand("dev@it") === "cat");
    await adapter.sendKeys("dev@it", ["BTab", "Escape", "Enter"]);
    await screenShows("^[[Z^[");
    await adapter.sendKeys("dev@it", ["C-c"]);
    await until("the shell in front", async () => await adapter.getPaneCommand("dev@it") === "bash");
    await type(`node -e "process.title='omp'; setTimeout(() => {}, 60000)"`);
    if (process.platform === "linux") await until("the program's own title", async () => await adapter.getPaneCommand("dev@it") === "omp");
    await adapter.sendKeys("dev@it", ["C-c"]);
    await until("the shell in front again", async () => await adapter.getPaneCommand("dev@it") === "bash");
    const pid = (await adapter.getPanePid("dev@it"))!;
    expect(await adapter.killSession("dev@it")).toEqual({ ok: true });
    expect(await adapter.probeSession("dev@it")).toEqual({ state: "absent" });
    await until("the shell to end", async () => { try { process.kill(pid, 0); return false; } catch { return true; } });
    expect((await rpc.call<{ sessions: unknown[] }>("session.list")).sessions).toEqual([]);
  }, 40_000);

  it("notices a shell that exits, and a server restart that leaves a plain shell in the tab", async () => {
    await adapter.createSession("dev@it", root, { SEAT_SECRET: SECRET });
    await type("exit 3");
    await until("the seat to read absent", async () => (await adapter.probeSession("dev@it")).state === "absent");
    expect(await adapter.createSession("dev@it", root, { SEAT_SECRET: SECRET })).toEqual({ ok: true });
    await type("echo running");
    await screenShows("running");
    // Rex writes its snapshot shortly after a change.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    await stop();
    expect((await adapter.probeSession("dev@it")).state).toBe("transport_unavailable");
    await start();
    expect(await adapter.probeSession("dev@it")).toEqual({ state: "absent" });
    expect(await adapter.createSession("dev@it", root, { SEAT_SECRET: SECRET })).toEqual({ ok: true });
    const { sessions } = await rpc.call<{ sessions: { session_id: string; label: string }[] }>("session.list");
    expect(sessions.map((s) => s.label)).toEqual(["it"]);
    expect((await rpc.call<{ blocks: unknown[] }>("session.list_blocks", { session_id: sessions[0]!.session_id })).blocks).toHaveLength(1);
    const files = (fs.readdirSync(path.join(root, "state"), { recursive: true }) as string[]).map((f) => path.join(root, "state", f)).filter((f) => fs.statSync(f).isFile());
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((f) => fs.readFileSync(f).includes(SECRET))).toEqual([]);
    await adapter.killSession("dev@it");
  }, 60_000);

  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const store = new RexSeatStore(db);
  /** A program that ignores a closing terminal's signal, as an agent that hangs would. */
  const runStubborn = async (seat: string): Promise<number> => {
    await adapter.sendText(seat, `node -e "process.on('SIGHUP', () => {}); console.log('agent', process.pid); setInterval(() => {}, 1000)"`);
    await adapter.sendKeys(seat, ["Enter"]);
    const screen = await until("the agent", async () => /^agent (\d+)$/m.exec((await adapter.capturePaneScreen(seat)) ?? ""));
    return Number(screen[1]);
  };
  /** Close the seat's tab as the app does, with undo: Rex hides it, and what runs in it goes on. */
  const closeWithUndo = async (seat: string) => {
    const { sessionId, blockId } = store.find(seat)!;
    const { blocks } = await rpc.call<{ blocks: { block_id: string; window_id: string }[] }>("session.list_blocks", { session_id: sessionId });
    const app = new RexRpcClient({ socketPath: socket });
    await app.call("session.attach", { session_id: sessionId });
    await app.call("session.close_window", { session_id: sessionId, window_id: blocks.find((block) => block.block_id === blockId)!.window_id, undoable: true });
    return app;
  };

  it("never has two agents for a seat whose tab was closed with undo, also after a daemon restart", async () => {
    await adapter.createSession("dev@it", root, {});
    const agent = await runStubborn("dev@it");
    const app = await closeWithUndo("dev@it");
    expect(await adapter.probeSession("dev@it")).toEqual({ state: "absent" });
    expect(alive(agent)).toBe(true);
    const later = new RexSeatAdapter({ rpc: new RexRpcClient({ socketPath: socket }), store: new RexSeatStore(db), pipeDir: path.join(root, "pipes") });
    expect(await later.createSession("dev@it", root, {})).toEqual({ ok: true });
    expect(alive(agent)).toBe(false);
    app.close();
    await later.killSession("dev@it");
    await later.closeControlClient();
  }, 40_000);

  it("replaces an agent in its pane, and exchanges a staged one with the seat", async () => {
    await adapter.createSession("dev@it", root, { OPENRIG_NODE_ID: "n1", WHO: "first" });
    const { pane, sessionId } = store.find("dev@it")!;
    const shell = (await adapter.getPanePid(pane))!;
    expect(await terminatePaneInPlace(adapter, pane, { pollMs: 50, timeoutMs: 3_000, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) })).toMatchObject({ ok: true });
    expect(alive(shell)).toBe(false);
    expect(await adapter.respawnPane(pane, "/bin/bash", { cwd: root, env: { WHO: "second" } })).toEqual({ ok: true });
    await type('echo "I am $WHO $OPENRIG_NODE_ID"');
    await screenShows("I am second n1");
    expect((await rpc.call<{ blocks: unknown[] }>("session.list_blocks", { session_id: sessionId })).blocks).toHaveLength(1);

    await adapter.createSession("openrig-switch-1", root, { OPENRIG_NODE_ID: "n1", OPENRIG_SESSION_NAME: "dev@it", WHO: "third" });
    const staged = store.find("openrig-switch-1")!.pane;
    expect(await adapter.swapRuntimeSwitchPanes({ nodeId: "n1", canonicalSession: "dev@it", stagingSession: "openrig-switch-1", canonicalPane: pane, stagedPane: staged })).toEqual({ ok: true });
    await type('echo "I am $WHO $OPENRIG_NODE_ID"');
    await screenShows("I am third n1");
    expect(await adapter.killSession("openrig-switch-1")).toEqual({ ok: true });
    const { windows } = await rpc.call<{ windows: { label: string }[] }>("session.view", { session_id: sessionId });
    expect(windows.map((window) => window.label)).toEqual(["dev"]);
    await adapter.killSession("dev@it");
  }, 40_000);
});

describe("the person's own Rex server", () => {
  it("is refused in a test process, whether reached by default or by name", async () => {
    const person = process.env.OPENRIG_TEST_REFUSE_DEFAULT_REX!.split(path.delimiter);
    expect(person.some((file) => file.endsWith(path.join("rex", "server.sock")))).toBe(true);
    for (const socketPath of person) {
      const client = new RexRpcClient({ socketPath });
      await expect(client.instanceId()).rejects.toMatchObject({ kind: "refused" });
      await expect(client.ensureServerRunning()).rejects.toMatchObject({ kind: "refused" });
    }
    expect(new RexRpcClient().socketPath.startsWith(process.env.OPENRIG_HOME!)).toBe(true);
  });
});
