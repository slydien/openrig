import { RexRpcError, type RexRpc } from "../../src/adapters/rex-rpc.js";

/** Above any pid the system gives, so nothing real is looked up. */
const FIRST_PID = 2 ** 30;

export interface FakeRexBlock {
  id: string; session: string; window: string; label: string; options: Record<string, unknown>;
  text: string; vt?: string; unwrapped?: string; exit: number | null; foreground: { pid: number; name: string }; shellPid: number;
  typed: string[]; status: Record<string, unknown>[];
}

/** An in-memory Rex server: the control API methods the seat adapter uses, answering as Rex 1.0.1 does. */
export class FakeRexRpc implements RexRpc {
  readonly socketPath = "/tmp/fake-rex.sock";
  instance = "run-1";
  down = false;
  readonly sessions = new Map<string, string>();
  readonly blocks = new Map<string, FakeRexBlock>();
  readonly calls: { method: string; payload: Record<string, unknown> }[] = [];
  /** Tabs closed with undo: gone for every call, their programs still running. */
  readonly hidden = new Map<string, FakeRexBlock>();
  /** Reads the seat's environment pipe, as the terminal's own shell would. */
  onStart: (block: FakeRexBlock) => void = () => {};
  private next = 1;

  async instanceId(): Promise<string> { this.check(); return this.instance; }
  async ensureServerRunning(): Promise<void> { this.check(); }
  close(): void {}
  private check(): void { if (this.down) throw new RexRpcError("unavailable", "no Rex server answers"); }

  /** A restart as Rex does it: same sessions, tabs and block ids, plain shells in them, another instance id. */
  restart(): void {
    this.instance = `run-${this.next++}`;
    for (const block of this.blocks.values()) { block.shellPid += 1000; block.foreground = { pid: block.shellPid, name: "bash" }; block.exit = null; }
  }

  closeWithUndo(id: string): void { this.hidden.set(id, this.blocks.get(id)!); this.blocks.delete(id); }
  undo(id: string): void { this.blocks.set(id, this.hidden.get(id)!); this.hidden.delete(id); }

  private addBlock(session: string, spec: { window_label: string; layout: { block: { options: Record<string, unknown> } } }, window?: string): FakeRexBlock {
    const n = this.next++;
    const block: FakeRexBlock = { id: `block:0000-${n}`, session, window: window ?? `window:${n}`, label: spec.window_label, options: spec.layout.block.options,
      text: "$ ", exit: null, shellPid: FIRST_PID + n, foreground: { pid: FIRST_PID + n, name: "bash" }, typed: [], status: [] };
    this.blocks.set(block.id, block);
    this.onStart(block);
    return block;
  }

  async call<T = unknown>(method: string, payload: Record<string, unknown> = {}): Promise<T> {
    this.check();
    this.calls.push({ method, payload });
    const session = payload.session_id as string;
    if (method === "session.list") return { sessions: [...this.sessions.keys()].map((session_id) => ({ session_id })) } as T;
    if (method === "session.create") {
      const id = `session:${this.next++}`;
      this.sessions.set(id, payload.label as string);
      const windows = (payload.initial_windows as Parameters<FakeRexRpc["addBlock"]>[1][]).map((spec) => ({ block_ids: [this.addBlock(id, spec).id] }));
      return { session_id: id, initial_windows: windows } as T;
    }
    if (!this.sessions.has(session)) throw new RexRpcError("session_not_found", `session not found: ${session}`);
    if (method === "session.new_window") return { block_ids: [this.addBlock(session, payload as never).id] } as T;
    if (method === "session.new_split") {
      const anchor = this.blocks.get(payload.anchor_id as string);
      if (!anchor) throw new RexRpcError("not_found", "anchor not found");
      return { block_ids: [this.addBlock(session, { window_label: anchor.label, layout: payload.layout as never }, anchor.window).id] } as T;
    }
    if (method === "session.list_blocks") return { blocks: [...this.blocks.values()].filter((b) => b.session === session).map((b) => ({ block_id: b.id, window_id: b.window })) } as T;
    if (method === "session.set_window_label") { for (const b of this.blocks.values()) if (b.window === payload.window_id) b.label = payload.label as string; return {} as T; }
    if (method === "session.view") return { windows: [...this.blocks.values()].filter((b) => b.session === session).map((b) => ({ window_id: b.window })) } as T;
    if (method === "session.destroy") { this.sessions.delete(session); return {} as T; }
    const block = this.blocks.get(payload.block_id as string);
    if (!block || block.session !== session) throw new RexRpcError("not_found", `block not found: ${String(payload.block_id)}`);
    if (method === "session.set_block_label") return {} as T;
    if (method === "block.close") { this.blocks.delete(block.id); return {} as T; }
    if (method === "block.event") {
      const event = payload.event as { type: string; payload: Record<string, string> };
      if (event.type === "paste") block.typed.push(`paste:${event.payload.text}`);
      else if (event.payload.action === "press") block.typed.push(`key:${event.payload.mods ? `${event.payload.mods}+` : ""}${event.payload.key}`);
      return {} as T;
    }
    if (method !== "block.method") throw new RexRpcError("method_not_found", method);
    const args = (payload.args ?? {}) as Record<string, unknown>;
    switch (payload.method) {
      case "process": return (block.exit !== null ? { last_exit: { exit_code: block.exit } }
        : { last_exit: null, child: { pid: block.shellPid, name: "bash", cwd: "/work" }, foreground: { ...block.foreground, cwd: "/work" } }) as T;
      case "size": return { columns: 20, rows: 3 } as T;
      case "write": block.typed.push(`write:${String(args.data)}`); return {} as T;
      case "program_status": return { records: block.status } as T;
      case "format": {
        const all = Buffer.from(args.unwrap ? block.unwrapped ?? block.text : args.format === "vt" ? block.vt ?? block.text : block.text);
        const max = args.max_bytes as number;
        return (all.length <= max ? { content: all.toString() } : { content: all.subarray(0, max).toString(), id: 1, total: all.length }) as T;
      }
      case "blob_read": {
        const all = Buffer.from(block.text), offset = args.offset as number;
        return { data: all.subarray(offset, offset + (args.max_bytes as number)).toString(), total: all.length } as T;
      }
      default: throw new RexRpcError("method_not_found", String(payload.method));
    }
  }
}
