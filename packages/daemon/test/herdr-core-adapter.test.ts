import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  HerdrCoreAdapter,
  foregroundCommand,
  isHerdrCoreAddress,
  translateTmuxKeyToHc,
} from "../src/adapters/herdr-core-adapter.js";
import {
  HerdrCoreRpcClient,
  HerdrCoreRpcError,
  resolveHerdrCoreSocket,
  type HerdrCoreEvent,
  type HerdrCoreRpcTransport,
  type HerdrCoreTerminal,
} from "../src/adapters/herdr-core-rpc.js";
import { resolveTerminalBackendMode } from "../src/domain/terminal-backend.js";

/** In-memory fake herdr-core JSON-RPC server implementing the OpenRPC v0.1.23 surface. */
class FakeHerdrCoreRpc implements HerdrCoreRpcTransport {
  readonly socketPath = "/tmp/fake-hc.sock";
  readonly session = "test";
  private nextNum = 1;
  readonly terminals = new Map<string, HerdrCoreTerminal>();
  readonly sends: Array<{ terminal: string; text: string; force?: boolean }> = [];
  readonly keys: Array<{ terminal: string; keys: string[] }> = [];
  readonly interrupts: string[] = [];
  readonly screens = new Map<string, string>();
  private eventListener: ((e: HerdrCoreEvent) => void) | null = null;

  emitEvent(event: HerdrCoreEvent): void {
    this.eventListener?.(event);
  }

  async call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (method === "server.status") return { ok: true } as T;

    if (method === "terminal.run") {
      const address = params.on ? `${params.on}/t${this.nextNum++}` : `t${this.nextNum++}`;
      const term: HerdrCoreTerminal = {
        address,
        argv: (params.argv as string[]) ?? (params.line ? ["sh", "-c", String(params.line)] : ["/bin/bash"]),
        cols: (params.size as { cols?: number })?.cols ?? 200,
        rows: (params.size as { rows?: number })?.rows ?? 120,
        created_ms: Date.now(),
        cwd: String(params.cwd ?? "/tmp"),
        exit_code: null,
        finished_ms: null,
        foreground: { name: "agy", argv: ["agy", "--mode", "accept-edits"], cwd: String(params.cwd ?? "/tmp"), pid: 4000 + this.nextNum },
        keep: Boolean(params.keep),
        labels: { ...((params.labels as Record<string, string>) ?? {}) },
        name: (params.name as string) ?? null,
        parent: null,
        pid: 4000 + this.nextNum,
        reason: null,
        reported: true,
        signal: null,
        state: "live",
        status: { state: "idle", app: "antigravity", msg: "", title: "" },
        status_ms: Date.now(),
        title: "agy",
        turn: 1,
      };
      this.terminals.set(address, term);
      this.screens.set(address, "Antigravity CLI\n❯ ");
      return term as T;
    }

    if (method === "terminal.list") {
      const wantedLabels = (params.labels as Record<string, string>) ?? {};
      const matched = [...this.terminals.values()].filter((t) => {
        if (!params.all && t.state !== "live") return false;
        return Object.entries(wantedLabels).every(([k, v]) => t.labels[k] === v);
      });
      return { terminals: matched } as T;
    }

    if (method === "terminal.get") {
      const term = this.terminals.get(String(params.terminal));
      if (!term) throw new HerdrCoreRpcError("not_found", `Unknown terminal ${params.terminal}`);
      return term as T;
    }

    if (method === "terminal.send") {
      const addr = String(params.terminal);
      const term = this.terminals.get(addr);
      if (!term) throw new HerdrCoreRpcError("not_found", `Unknown terminal ${addr}`);
      if (term.status?.state === "blocked" && !params.force) {
        throw new HerdrCoreRpcError("blocked", `Terminal ${addr} is blocked; pass force to type anyway`);
      }
      this.sends.push({ terminal: addr, text: String(params.text), force: params.force as boolean | undefined });
      return { started: true, status: "working", turn: 2 } as T;
    }

    if (method === "terminal.keys") {
      const addr = String(params.terminal);
      if (!this.terminals.has(addr)) throw new HerdrCoreRpcError("not_found", `Unknown terminal ${addr}`);
      this.keys.push({ terminal: addr, keys: params.keys as string[] });
      return {} as T;
    }

    if (method === "terminal.interrupt") {
      this.interrupts.push(String(params.terminal));
      return {} as T;
    }

    if (method === "terminal.read") {
      const addr = String(params.terminal);
      const text = this.screens.get(addr) ?? "";
      return { complete: true, how: "screen", text, why: null } as T;
    }

    if (method === "terminal.label") {
      const term = this.terminals.get(String(params.terminal));
      if (!term) throw new HerdrCoreRpcError("not_found", "not found");
      Object.assign(term.labels, params.labels as Record<string, string>);
      return {} as T;
    }

    if (method === "terminal.kill") {
      const term = this.terminals.get(String(params.terminal));
      if (term) term.state = "finished";
      return {} as T;
    }

    if (method === "terminal.rm") {
      this.terminals.delete(String(params.terminal));
      return {} as T;
    }

    throw new HerdrCoreRpcError("method_not_found", `Unhandled ${method}`);
  }

  async subscribe(_params: Record<string, unknown>, onEvent: (e: HerdrCoreEvent) => void) {
    this.eventListener = onEvent;
    return {
      initial: { seq: 1, terminals: [...this.terminals.values()] },
      close: () => { this.eventListener = null; },
    };
  }
}

describe("HerdrCoreAdapter & SeatTerminalBackend", () => {
  it("resolves terminal backend preference cleanly with herdr-core default and tmux opt-in", () => {
    expect(resolveTerminalBackendMode({ env: {} })).toBe("herdr-core");
    expect(resolveTerminalBackendMode({ env: { OPENRIG_TERMINAL_BACKEND: "tmux" } })).toBe("tmux");
    expect(resolveTerminalBackendMode({ env: { OPENRIG_TERMINAL_BACKEND: "hc" } })).toBe("herdr-core");
    expect(resolveTerminalBackendMode({ env: {}, configured: "tmux" })).toBe("tmux");
    expect(resolveTerminalBackendMode({ env: {}, hasExplicitTmuxTestStub: true })).toBe("tmux");
  });

  it("translates tmux key names to herdr-core keys and recognizes hc addresses", () => {
    expect(translateTmuxKeyToHc("Enter")).toBe("enter");
    expect(translateTmuxKeyToHc("Escape")).toBe("esc");
    expect(translateTmuxKeyToHc("C-c")).toBe("ctrl+c");
    expect(translateTmuxKeyToHc("BTab")).toBe("shift+tab");
    expect(translateTmuxKeyToHc("M-x")).toBe("alt+x");
    expect(isHerdrCoreAddress("t7")).toBe(true);
    expect(isHerdrCoreAddress("ai-dev/t12")).toBe(true);
    expect(isHerdrCoreAddress("dev-build@starter")).toBe(false);
    expect(resolveHerdrCoreSocket({ HC_SESSION: "dev", XDG_RUNTIME_DIR: "/run/user/1000" }).socketPath)
      .toBe("/run/user/1000/herdr-core/dev.sock");
  });

  it("creates, lists, inspects, messages, interrupts, and kills seats natively in herdr-core", async () => {
    const rpc = new FakeHerdrCoreRpc();
    const statusUpdates: Array<{ seat: string; state: string }> = [];
    const adapter = new HerdrCoreAdapter({
      rpc,
      daemonInstance: "inst-1",
      onAgentStatusEvent: (seat, _addr, status) => {
        if (status) statusUpdates.push({ seat, state: status.state });
      },
    });

    expect((await adapter.startServer()).ok).toBe(true);
    const created = await adapter.createSession("dev-build@starter", "/workspace/app", {
      OPENRIG_NODE_ID: "node-1",
      OPENRIG_RUNTIME: "antigravity",
    });
    expect(created.ok).toBe(true);

    const addr = await adapter.resolveTerminalAddress("dev-build@starter");
    expect(addr).toBe("t1");
    expect(await adapter.hasSession("dev-build@starter")).toBe(true);
    expect((await adapter.probeSession("dev-build@starter")).state).toBe("present");

    const sessions = await adapter.listSessions();
    expect(sessions.map((s) => s.name)).toEqual(["dev-build@starter"]);

    const panes = await adapter.listPanes("dev-build@starter");
    expect(panes[0]?.id).toBe("t1");
    expect(await adapter.getPaneCommand("dev-build@starter")).toBe("agy");

    // OSC 7501 status read & push event
    const status = await adapter.getAgentStatus("dev-build@starter");
    expect(status?.state).toBe("idle");
    const term = rpc.terminals.get("t1")!;
    term.status = { state: "working", app: "antigravity" };
    rpc.emitEvent({ terminal: term });
    expect(statusUpdates).toEqual([{ seat: "dev-build@starter", state: "working" }]);

    // sendText submits via terminal.send and suppresses an immediate duplicate Enter
    expect((await adapter.sendText("dev-build@starter", "Fix the tests")).ok).toBe(true);
    expect(rpc.sends).toHaveLength(1);
    expect((await adapter.sendKeys("dev-build@starter", ["Enter"])).ok).toBe(true);
    expect(rpc.keys).toHaveLength(0);

    // Non-Enter keys always go through terminal.keys
    expect((await adapter.sendKeys("dev-build@starter", ["Escape", "C-c"])).ok).toBe(true);
    expect(rpc.keys).toEqual([{ terminal: "t1", keys: ["esc", "ctrl+c"] }]);

    expect((await adapter.interrupt("dev-build@starter")).ok).toBe(true);
    expect(rpc.interrupts).toEqual(["t1"]);

    // Capture & batch capture
    expect(await adapter.capturePaneContent("dev-build@starter", 40)).toContain("Antigravity CLI");
    const batch = await adapter.capturePanesContent(["dev-build@starter"], 20);
    expect(batch?.get("dev-build@starter")?.pane?.id).toBe("t1");

    // Label-backed tmux options
    await adapter.setSessionOption("dev-build@starter", "@rigged_node_id", "node-1");
    expect(await adapter.getSessionOption("dev-build@starter", "@rigged_node_id")).toBe("node-1");

    // Clean kill & removal
    expect((await adapter.killSession("dev-build@starter")).ok).toBe(true);
    expect(await adapter.hasSession("dev-build@starter")).toBe(false);
    await adapter.close();
  });

  it("reports the foreground program from herdr-core's real terminal.get shape, not the pane's shell", async () => {
    const rpc = new FakeHerdrCoreRpc();
    const adapter = new HerdrCoreAdapter({ rpc, daemonInstance: "inst-1" });
    await adapter.createSession("dev-qa@factory", "/workspace/app", {});

    // A live Antigravity seat's `hc get` payload (trimmed): the pane runs /bin/bash, agy is in the foreground,
    // and herdr-core's Foreground has pid/name/argv/cwd and no `command`.
    const real = JSON.parse(`{
      "address": "t1", "argv": ["/bin/bash"], "cols": 200, "rows": 120, "created_ms": 1796851869962,
      "cwd": "/workspace/app", "exit_code": null, "finished_ms": null,
      "foreground": {
        "argv": ["agy", "--mode", "accept-edits", "--settings", "/state/launch-settings.json"],
        "cwd": "/workspace/app", "name": "agy", "pid": 680228
      },
      "keep": true, "labels": {}, "name": null, "parent": null, "pid": 680187, "reason": null,
      "reported": true, "signal": null, "state": "live", "status": {"app": "antigravity", "state": "idle"},
      "status_ms": 1796851871249, "title": "ubuntu@ai-dev", "turn": 0
    }`) as HerdrCoreTerminal;
    real.labels = { ...rpc.terminals.get("t1")!.labels };
    rpc.terminals.set("t1", real);

    expect(await adapter.getPaneCommand("dev-qa@factory")).toBe("agy");
    expect(await adapter.getPanePid("dev-qa@factory")).toBe(680228);
    const processes = await adapter.readAllPaneProcesses();
    expect(processes?.get("t1")).toEqual({ pid: 680228, command: "agy", dead: false });
  });

  it("names the foreground program by OS name, then foreground argv[0], then the terminal's argv[0], as a basename", () => {
    const claude = ["/home/u/.local/bin/claude", "--session-id", "x"];
    expect(foregroundCommand({ argv: ["/bin/bash"], foreground: { name: "claude", argv: claude, cwd: "/", pid: 1 } }))
      .toBe("claude");
    expect(foregroundCommand({ argv: ["/bin/bash"], foreground: { argv: claude, pid: 1 } })).toBe("claude");
    expect(foregroundCommand({ argv: ["/bin/bash"], foreground: null })).toBe("bash");
    expect(foregroundCommand({ argv: ["agy"], foreground: null })).toBe("agy");
    expect(foregroundCommand({ argv: [], foreground: null })).toBeNull();
  });

  it("rebinds terminal address on respawnPane (handover) and notifies listeners", async () => {
    const rpc = new FakeHerdrCoreRpc();
    const rebinds: Array<{ seat: string; from: string; to: string }> = [];
    const adapter = new HerdrCoreAdapter({
      rpc,
      daemonInstance: "inst-1",
      onTerminalRebound: (seat, from, to) => rebinds.push({ seat, from, to }),
    });

    await adapter.createSession("dev-build@starter", "/workspace/app", { OPENRIG_OCCUPANT_GENERATION: "gen-1" });
    expect(await adapter.resolveTerminalAddress("dev-build@starter")).toBe("t1");

    const res = await adapter.respawnPane("dev-build@starter", "agy --mode auto", {
      cwd: "/workspace/app",
      env: { OPENRIG_OCCUPANT_GENERATION: "gen-2" },
    });
    expect(res.ok).toBe(true);
    expect(await adapter.resolveTerminalAddress("dev-build@starter")).toBe("t2");
    expect(rebinds).toEqual([{ seat: "dev-build@starter", from: "t1", to: "t2" }]);
    expect(rpc.terminals.has("t1")).toBe(false);
    expect(rpc.terminals.get("t2")?.labels["openrig.generation"]).toBe("gen-2");
  });

  it("routes unbracketed single-key prompt answers via terminal.keys and passes force on blocked terminals", async () => {
    const rpc = new FakeHerdrCoreRpc();
    const adapter = new HerdrCoreAdapter({ rpc, daemonInstance: "inst-1" });
    await adapter.createSession("dev-build@starter", "/workspace/app");
    const term = rpc.terminals.get("t1")!;
    term.status = { state: "blocked", app: "claude-code" };

    // Normal sendText without force fails while blocked
    const refused = await adapter.sendText("dev-build@starter", "hello");
    expect(refused.ok).toBe(false);
    expect(refused.code).toBe("blocked");

    // Unbracketed single-key answer (e.g. "1" for permission prompt) uses terminal.keys and does NOT suppress follow-up Enter
    const keyAnswer = await adapter.sendText("dev-build@starter", "1", undefined, { bracketed: false, force: true });
    expect(keyAnswer.ok).toBe(true);
    expect(rpc.keys).toEqual([{ terminal: "t1", keys: ["1"] }]);
    expect(rpc.sends).toHaveLength(0);
    expect((await adapter.sendKeys("dev-build@starter", ["Enter"])).ok).toBe(true);
    expect(rpc.keys).toEqual([
      { terminal: "t1", keys: ["1"] },
      { terminal: "t1", keys: ["enter"] },
    ]);

    // Multi-character forced/unbracketed send uses terminal.send with force: true
    const forced = await adapter.sendText("dev-build@starter", "yes please", undefined, { bracketed: false, force: true });
    expect(forced.ok).toBe(true);
    expect(rpc.sends).toEqual([{ terminal: "t1", text: "yes please", force: true }]);
    await adapter.close();
  });

  it("drives a real isolated herdr-core daemon over its Unix socket (create -> send -> read -> kill)", async () => {
    let hasHc = false;
    try {
      execFileSync("hc", ["--version"], { stdio: "pipe" });
      hasHc = true;
    } catch {
      hasHc = false;
    }
    if (!hasHc) return;

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-hc-real-"));
    const stateDir = path.join(tmp, "state");
    const cfgDir = path.join(tmp, "cfg");
    const rtDir = path.join(tmp, "rt");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.mkdirSync(rtDir, { recursive: true });
    const sock = path.join(rtDir, "core.sock");
    const env = {
      ...process.env,
      XDG_STATE_HOME: stateDir,
      XDG_CONFIG_HOME: cfgDir,
      XDG_RUNTIME_DIR: rtDir,
      HC_SOCKET: sock,
    };

    try {
      // Boot isolated herdr-core daemon
      execFileSync("hc", ["ls", "--json"], { env, stdio: "pipe" });

      const rpc = new HerdrCoreRpcClient({ socketPath: sock, env });
      const adapter = new HerdrCoreAdapter({ rpc, daemonInstance: "real-smoke" });

      const created = await adapter.createSession("smoke-seat@test", tmp);
      expect(created.ok).toBe(true);
      expect(await adapter.hasSession("smoke-seat@test")).toBe(true);
      const addr = await adapter.getSeatAddress("smoke-seat@test");
      expect(addr).toBeTruthy();

      const sent = await adapter.sendShellCommand("smoke-seat@test", "echo OPENRIG_HC_OK_42");
      expect(sent.ok).toBe(true);

      let captured = "";
      for (let i = 0; i < 20; i++) {
        captured = (await adapter.capturePaneContent("smoke-seat@test", 40)) ?? "";
        if (captured.includes("OPENRIG_HC_OK_42")) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(captured).toContain("OPENRIG_HC_OK_42");

      const killed = await adapter.killSession("smoke-seat@test");
      expect(killed.ok).toBe(true);
      expect(await adapter.hasSession("smoke-seat@test")).toBe(false);
      await adapter.close();
    } finally {
      try {
        execFileSync("hc", ["server", "stop"], { env, stdio: "pipe", timeout: 3000 });
      } catch { /* ignore */ }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
