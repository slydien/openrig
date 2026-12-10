import {
  HerdrCoreRpcError,
  type HerdrCoreEvent,
  type HerdrCoreRpcTransport,
  type HerdrCoreTerminal,
} from "../../src/adapters/herdr-core-rpc.js";

/** In-memory fake herdr-core JSON-RPC server implementing the OpenRPC v0.1.23 surface. */
export class FakeHerdrCoreRpc implements HerdrCoreRpcTransport {
  readonly socketPath = "/tmp/fake-hc.sock";
  readonly session = "test";
  private nextNum = 1;
  readonly terminals = new Map<string, HerdrCoreTerminal>();
  readonly sends: Array<{ terminal: string; text: string; force?: boolean }> = [];
  readonly keys: Array<{ terminal: string; keys: string[] }> = [];
  readonly interrupts: string[] = [];
  readonly screens = new Map<string, string>();
  failLabelOn: string | null = null;
  /** A terminal.label on this address is applied, then reported as a timeout (the request landed late). */
  labelTimesOutAfterApplyingOn: string | null = null;
  /** A terminal started without argv or line shows its shell (bash) in the foreground, as herdr-core reports it. */
  shellForeground = false;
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
        foreground: this.shellForeground && !params.argv && !params.line
          ? { name: "bash", argv: ["bash"], cwd: String(params.cwd ?? "/tmp"), pid: 4000 + this.nextNum }
          : { name: "agy", argv: ["agy", "--mode", "accept-edits"], cwd: String(params.cwd ?? "/tmp"), pid: 4000 + this.nextNum },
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
      if (this.failLabelOn === term.address) throw new HerdrCoreRpcError("unavailable", "label failed");
      const landsButTimesOut = this.labelTimesOutAfterApplyingOn === term.address;
      // As herdr-core does: `key=""` removes a label. The result is the terminal.
      for (const [key, value] of Object.entries(params.labels as Record<string, string>)) {
        if (value === "") delete term.labels[key];
        else term.labels[key] = value;
      }
      if (landsButTimesOut) throw new HerdrCoreRpcError("timeout", "label timed out after the core applied it");
      return { ...term, labels: { ...term.labels } } as T;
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
