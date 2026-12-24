// Seat terminal backend for Rex (`terminal.backend = "rex"`): each seat runs directly in a Rex terminal (a "block"), with no
// tmux underneath, in its own tab of its rig's Rex session. Rex pastes without submitting, as tmux does, so this replaces
// only the terminal primitives of TmuxAdapter: its typing guard, launch staging and delivery checks apply unchanged.
//
// Not here yet: replacing a seat's agent in its terminal (handover, `set-runtime`, restart in place). Those are refused
// before anything is stopped; see `inPlaceReplacementRefusal`.

import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type { SeatTerminalBackend, TerminalBackendKind } from "../domain/terminal-backend.js";
import { RexRpcClient, RexRpcError, type RexRpc } from "./rex-rpc.js";
import { createSeatEnvironmentPipe, seatEnvironmentScript, seatShellCommand } from "./rex-seat-environment.js";
import type { RexSeatRecord, RexSeatStore } from "./rex-seat-store.js";
import {
  classifyWriteError,
  TmuxAdapter,
  type PaneCapture,
  type PaneTerminal,
  type ProcessLimitsMode,
  type SessionProbe,
  type StopPhase,
  type TmuxPane,
  type TmuxResult,
  type TmuxSession,
  type TmuxWindow,
} from "./tmux.js";

const FLAVOR = "com.superlogical.terminal.shell";
const LABEL_MAX = 128;
/** A read this long comes whole; a longer history is kept by Rex and only its end is fetched. */
const READ_BYTES = 256 * 1024;
const CHUNK_BYTES = 960 * 1024;
/** Which of a seat's variables outlive a daemon restart, in the seat's record. Never a token. */
const IDENTITY = ["OPENRIG_NODE_ID", "OPENRIG_SESSION_NAME", "OPENRIG_RUNTIME", "OPENRIG_OCCUPANT_GENERATION"] as const;
const IN_PLACE = "Replacing or restarting a seat's agent in place isn't supported on the Rex terminal backend yet. Nothing was stopped.";

interface RexProcess { pid: number; name: string; cwd?: string }
interface RexProcesses { last_exit: { exit_code: number } | null; child?: RexProcess | null; foreground?: RexProcess | null }
interface RexRead { content: string; id?: number; total?: number }
interface LiveSeat { record: RexSeatRecord; processes: RexProcesses }
interface ReadOptions { escapeSequences?: boolean; joinWrappedLines?: boolean }

interface RexKey { key: string; mods: string; codepoint: number }

const NAMED_KEYS: Readonly<Record<string, string>> = {
  Enter: "enter", KPenter: "enter", Escape: "escape", Tab: "tab", Space: "space", BSpace: "backspace", DC: "delete",
  Up: "arrow_up", Down: "arrow_down", Left: "arrow_left", Right: "arrow_right", Home: "home", End: "end",
  PPage: "page_up", PageUp: "page_up", NPage: "page_down", PageDown: "page_down",
};

/** A tmux key name as Rex's key event; null for text, which tmux types as it is. */
export function rexKey(key: string): RexKey | null {
  if (key === "BTab") return { key: "tab", mods: "shift", codepoint: 0 };
  if (NAMED_KEYS[key]) return { key: NAMED_KEYS[key]!, mods: "", codepoint: key === "Space" ? 32 : 0 };
  if (/^F([1-9]|1[0-2])$/.test(key)) return { key: key.toLowerCase(), mods: "", codepoint: 0 };
  const modified = /^([CMS])-(.+)$/.exec(key);
  if (!modified) return null;
  const mods = { C: "ctrl", M: "alt", S: "shift" }[modified[1] as "C" | "M" | "S"];
  const base = modified[2]!;
  if (NAMED_KEYS[base]) return { key: NAMED_KEYS[base]!, mods, codepoint: 0 };
  if (/^[A-Za-z]$/.test(base)) return { key: `key_${base.toLowerCase()}`, mods, codepoint: base.toLowerCase().charCodeAt(0) };
  throw new Error(`the key ${key} has no Rex equivalent; nothing was sent`);
}

/** The last `count` rows of `rows`, joined where the terminal wrapped them. `joined` is the same text without wraps: the
 *  same characters, so the tail that holds as many of them is the same stretch of screen. */
export function joinedTail(rows: string[], joined: string[]): string[] {
  const size = (line: string) => line.replace(/\s/g, "").length;
  let wanted = rows.reduce((sum, line) => sum + size(line), 0);
  let start = joined.length;
  while (start > 0 && wanted > 0) wanted -= size(joined[--start]!);
  return joined.slice(start);
}

/** What runs in front, named as tmux names it: on Linux from its command line, which is where a program that titles itself
 *  (`omp`, run by node) shows its name. Rex gives the kernel's name, which is also what tmux uses on macOS. */
async function foregroundName({ foreground, child }: RexProcesses): Promise<string | null> {
  const front = foreground ?? child;
  if (!front) return null;
  const commandLine = process.platform === "linux" ? await readFile(`/proc/${front.pid}/cmdline`, "utf8").catch(() => "") : "";
  const program = commandLine.split("\0")[0]!.trim().replace(/^-/, "").split(" ")[0]!;
  return basename(program) || front.name;
}

function rigOf(seat: string): string { return seat.slice(seat.lastIndexOf("@") + 1); }
function tabLabel(seat: string): string { return (seat.includes("@") ? seat.slice(0, seat.lastIndexOf("@")) : seat).slice(0, LABEL_MAX); }

/** A tmux-style target (`=seat:`, `seat:0.0`, `seat`, `block:<uuid>`) as a seat name or block id. */
function targetKey(target: string): string {
  if (target.startsWith("block:")) return target;
  return target.trim().replace(/^=/, "").replace(/:(?:\d+(?:\.\d+)?)?$/, "");
}

const isAbsent = (err: unknown): boolean => err instanceof RexRpcError && ["not_found", "session_not_found"].includes(err.kind);
const failure = (err: unknown): TmuxResult => err instanceof RexRpcError
  ? { ok: false, code: isAbsent(err) ? "session_not_found" : `rex_${err.kind}`, message: err.message } : classifyWriteError(err);

export interface RexSeatAdapterOpts {
  store: RexSeatStore;
  /** Where the one-use environment pipes are made. */
  pipeDir: string;
  rpc?: RexRpc;
  size?: { columns: number; rows: number };
  launchTimeoutMs?: number;
}

export class RexSeatAdapter extends TmuxAdapter implements SeatTerminalBackend {
  override readonly backendKind: TerminalBackendKind = "rex";
  override readonly inPlaceReplacementRefusal: string = IN_PLACE;
  readonly rpc: RexRpc;
  private readonly store: RexSeatStore;
  private readonly pipeDir: string;
  private readonly size: { columns: number; rows: number };
  private readonly launchTimeoutMs: number;
  /** Each running seat's environment, for the daemon's own reads. In memory only: it holds tokens. */
  private readonly seatEnv = new Map<string, Map<string, string>>();
  /** Per rig, the last start or stop: two seats starting together share one new session. */
  private readonly rigQueue = new Map<string, Promise<unknown>>();

  constructor(opts: RexSeatAdapterOpts) {
    super(async (command) => { throw new Error(`not available on the Rex terminal backend: ${command.split(" ").slice(0, 2).join(" ")}`); });
    this.store = opts.store;
    this.pipeDir = opts.pipeDir;
    this.rpc = opts.rpc ?? new RexRpcClient();
    this.size = opts.size ?? { columns: 200, rows: 120 };
    this.launchTimeoutMs = opts.launchTimeoutMs ?? 15_000;
  }

  /** The daemon calls this as it stops. The seats keep running. */
  override async closeControlClient(): Promise<void> { this.rpc.close(); }

  // --- Which terminal is a seat's ---

  private block<T>(record: Pick<RexSeatRecord, "sessionId" | "blockId">, method: string, args: Record<string, unknown> = {}): Promise<T> {
    return this.rpc.call<T>("block.method", { session_id: record.sessionId, block_id: record.blockId, method, args });
  }

  /** The seat's terminal as Rex has it now, or null when Rex positively has none from this server run. Throws when Rex
   *  can't be read. A program that ended leaves its terminal, with `last_exit` set. */
  private async observe(record: RexSeatRecord | null): Promise<LiveSeat | null> {
    if (!record || await this.rpc.instanceId() !== record.instanceId) return null;
    try { return { record, processes: await this.block<RexProcesses>(record, "process") }; }
    catch (err) { if (!isAbsent(err)) throw err; }
    // The person can move a tab to another session; its block id stays.
    const { sessions } = await this.rpc.call<{ sessions: { session_id: string }[] | null }>("session.list");
    for (const { session_id } of sessions ?? []) {
      if (session_id === record.sessionId) continue;
      const moved = { ...record, sessionId: session_id };
      try {
        const processes = await this.block<RexProcesses>(moved, "process");
        this.store.save(moved);
        return { record: moved, processes };
      } catch (err) { if (!isAbsent(err)) throw err; }
    }
    return null;
  }

  private async running(target: string): Promise<LiveSeat | null> {
    const seat = await this.observe(this.store.find(targetKey(target)));
    return seat && !seat.processes.last_exit ? seat : null;
  }

  /** As tmux does, a missing session is an error whose text says so. */
  private async requireRunning(target: string): Promise<LiveSeat> {
    const seat = await this.running(target);
    if (!seat) throw new Error(`can't find session: ${targetKey(target)}`);
    return seat;
  }

  private async allRunning(): Promise<LiveSeat[]> {
    const seats = await Promise.all(this.store.all().map((record) => this.observe(record)));
    return seats.filter((seat): seat is LiveSeat => !!seat && !seat.processes.last_exit);
  }

  // --- Server and sessions ---

  override async startServer(): Promise<TmuxResult> {
    if (process.platform === "win32") return { ok: false, code: "rex_unavailable", message: "The Rex terminal backend needs macOS or Linux." };
    try { await this.rpc.ensureServerRunning(); return { ok: true }; }
    catch (err) { return failure(err); }
  }

  override async probeSession(name: string): Promise<SessionProbe> {
    try { return { state: await this.running(name) ? "present" : "absent" }; }
    catch (err) { return { state: "transport_unavailable", cause: (err as Error).message }; }
  }

  override async hasSession(name: string): Promise<boolean> { return (await this.probeSession(name)).state === "present"; }

  override async listSessions(): Promise<TmuxSession[]> {
    try {
      return (await this.allRunning()).map(({ record }) => ({ name: record.seat, windows: 1,
        created: String(Math.floor(Date.parse(record.createdAt) / 1000)), attached: false }));
    } catch { return []; }
  }

  override async listWindows(name: string): Promise<TmuxWindow[]> {
    const { record } = await this.requireRunning(name);
    return [{ index: 0, name: tabLabel(record.seat), panes: 1, active: true }];
  }

  override async listSessionWindows(name: string): Promise<TmuxWindow[]> { return this.listWindows(name); }

  override async listPanes(target: string): Promise<TmuxPane[]> {
    const { record, processes } = await this.requireRunning(target);
    const size = await this.block<{ columns: number; rows: number }>(record, "size");
    return [{ id: record.blockId, index: 0, cwd: processes.foreground?.cwd ?? processes.child?.cwd ?? "", width: size.columns, height: size.rows, active: true }];
  }

  override async createSession(name: string, cwd?: string, env: Record<string, string> = {},
    launchOpts?: { processLimitsMode?: ProcessLimitsMode }): Promise<TmuxResult> {
    const nodeId = env["OPENRIG_NODE_ID"];
    if (this.deliveryGuard && (!nodeId || !this.deliveryGuard.ownsLifecycle(nodeId))) {
      return { ok: false, code: "guard_lease_required", message: "Managed launch requires a lifecycle lease before terminal creation." };
    }
    if (nodeId && this.seatProcessLimits?.(nodeId) && launchOpts?.processLimitsMode !== "recovery") {
      return { ok: false, code: "process_limits_unsupported", message: "This seat sets process_limits, which the Rex terminal backend can't apply. Remove them from the rig spec, or use the tmux backend." };
    }
    try {
      const blockId = await this.inRigOrder(rigOf(name), () => this.startSeat(name, cwd, env));
      if (this.deliveryGuard && nodeId) {
        this.deliveryGuard.noteFreshLifecyclePane(nodeId, blockId);
        this.freshManaged.set(name, { nodeId, pane: blockId });
      }
      return { ok: true };
    } catch (err) { return failure(err); }
  }

  private inRigOrder<T>(rig: string, step: () => Promise<T>): Promise<T> {
    const next = (this.rigQueue.get(rig) ?? Promise.resolve()).then(step, step);
    this.rigQueue.set(rig, next.catch(() => {}));
    return next;
  }

  private async startSeat(seat: string, cwd: string | undefined, env: Record<string, string>): Promise<string> {
    const instanceId = await this.rpc.instanceId();
    const previous = this.store.find(seat);
    if (previous) {
      const kept = await this.observe(previous);
      if (kept && !kept.processes.last_exit) throw new Error(`duplicate session: ${seat}`);
      await this.closeLeftover(previous, instanceId);
    }
    // Empty capture settings, as on tmux: the server's inherited ones must not override config.json in the seat.
    const seatEnv = { OPENRIG_TRANSCRIPTS_LINES: "", OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS: "", ...env, OPENRIG_SESSION_NAME: seat };
    const script = seatEnvironmentScript(seatEnv);
    const shell = (await this.getDefaultShell())!;
    const pipe = await createSeatEnvironmentPipe(this.pipeDir);
    try {
      const { sessionId, blockId } = await this.openTab(seat, {
        shell: "none", command: seatShellCommand(pipe.path, shell), ...(cwd ? { cwd } : {}), size: this.size,
        // The terminal stays when its program ends, so an exit and a closed tab can be told apart.
        exit: { on_completion: false },
      });
      const record: RexSeatRecord = { seat, sessionId, blockId, instanceId, createdAt: new Date().toISOString(),
        options: { "@rigged_session_name": seat }, identity: Object.fromEntries(IDENTITY.flatMap((key) => seatEnv[key as keyof typeof seatEnv] ? [[key, seatEnv[key as keyof typeof seatEnv]]] : [])) };
      this.store.save(record);
      try { await pipe.deliver(script, this.launchTimeoutMs); }
      catch (err) {
        await this.closeTerminal(record);
        throw new Error(`The seat's shell didn't get its OpenRig environment, so its terminal was closed: ${(err as Error).message}`);
      }
      this.seatEnv.set(seat, new Map(Object.entries(seatEnv)));
      return blockId;
    } finally { await pipe.discard(); }
  }

  /** A tab in the rig's session, which is made with it when the rig has none. The person's current tab stays in front. */
  private async openTab(seat: string, options: Record<string, unknown>): Promise<{ sessionId: string; blockId: string }> {
    const rig = rigOf(seat);
    const layout = { block: { flavor: FLAVOR, label: tabLabel(seat), options } };
    const known = this.store.rigSession(rig);
    if (known) {
      try {
        const made = await this.rpc.call<{ block_ids: string[] }>("session.new_window", { session_id: known, window_label: tabLabel(seat), layout, focus: false });
        return { sessionId: known, blockId: made.block_ids[0]! };
      } catch (err) { if (!(err instanceof RexRpcError) || err.kind !== "session_not_found") throw err; }
    }
    const made = await this.rpc.call<{ session_id: string; initial_windows: { block_ids: string[] }[] }>("session.create",
      { label: rig.slice(0, LABEL_MAX), initial_windows: [{ window_label: tabLabel(seat), layout }] });
    this.store.setRigSession(rig, made.session_id);
    return { sessionId: made.session_id, blockId: made.initial_windows[0]!.block_ids[0]! };
  }

  /** Before a seat starts again: close the tab its last run left, unless someone is using the shell in it. */
  private async closeLeftover(record: RexSeatRecord, instanceId: string): Promise<void> {
    if (record.instanceId !== instanceId) {
      try {
        const { child, foreground } = await this.block<RexProcesses>(record, "process");
        if (child && foreground && child.pid !== foreground.pid) { this.store.remove(record.blockId); return; }
      } catch (err) { if (!isAbsent(err)) throw err; }
    }
    await this.closeTerminal(record);
  }

  /** End the program in this terminal and close it, and the rig's session once no tab is left in it. Only the seat's own
   *  terminal: the person may have put others in the same tab. */
  private async closeTerminal(record: RexSeatRecord): Promise<void> {
    try { await this.rpc.call("block.close", { session_id: record.sessionId, block_id: record.blockId }); }
    catch (err) { if (!isAbsent(err)) throw err; }
    this.store.remove(record.blockId);
    this.seatEnv.delete(record.seat);
    if (this.store.rigSession(rigOf(record.seat)) !== record.sessionId) return;
    try {
      const view = await this.rpc.call<{ windows?: unknown[] | null }>("session.view", { session_id: record.sessionId });
      if (!view.windows?.length) await this.rpc.call("session.destroy", { session_id: record.sessionId });
    } catch { /* an empty session left behind does no harm */ }
  }

  override async killSession(name: string, beforeEffect?: () => void | Promise<void>,
    options?: { onlyPane: string; staging?: true }): Promise<TmuxResult> {
    let stopPhase: StopPhase = "none";
    if (!this.deliveryGuard && (beforeEffect || (options && !options.staging))) {
      return { ok: false, code: "guard_unavailable", message: "Checked stop requires the delivery guard.", stopPhase };
    }
    const result = await this.guardedInput(name, async (_pane, beforeWrite) => {
      try {
        const { record } = await this.requireRunning(name);
        if (options && options.onlyPane !== record.blockId) {
          return { ok: false, code: "guard_target_changed", message: "The expected terminal no longer matches the stop target; nothing was stopped." };
        }
        return await this.inRigOrder(rigOf(record.seat), async () => {
          await beforeEffect?.();
          beforeWrite();
          stopPhase = "kill_attempted";
          await this.closeTerminal(record);
          this.freshManaged.delete(name);
          return { ok: true as const };
        });
      } catch (err) { return failure(err); }
    }, true);
    if (!result.ok && result.code === "session_not_found") {
      // Nothing runs there, but its tab may still show an ended program or, after a Rex restart, an empty shell.
      const left = this.store.find(targetKey(name));
      if (left) await this.rpc.instanceId().then((instanceId) => this.closeLeftover(left, instanceId)).catch(() => {});
    }
    return beforeEffect || !result.ok ? { ...result, stopPhase } : result;
  }

  // --- Input ---

  protected override async sendTextUnchecked(target: string, text: string, beforeWrite: () => void, bracketed = true,
    policy?: { beforePaste: () => Promise<void>; afterPaste: () => Promise<void> }): Promise<TmuxResult> {
    try {
      const { record } = await this.requireRunning(target);
      if (policy) await policy.beforePaste();
      beforeWrite();
      if (bracketed) await this.event(record, { type: "paste", payload: { text } });
      else await this.block(record, "write", { data: text });
      if (policy) await policy.afterPaste();
      return { ok: true };
    } catch (err) { return failure(err); }
  }

  protected override async sendKeysUnchecked(target: string, keys: string[]): Promise<TmuxResult> {
    try {
      const events = keys.map((key) => rexKey(key) ?? key);
      const { record } = await this.requireRunning(target);
      for (const event of events) {
        if (typeof event === "string") { if (event) await this.block(record, "write", { data: event }); continue; }
        const payload = { key: event.key, mods: event.mods, consumed_mods: "", text: event.key === "space" && !event.mods ? " " : "",
          unshifted_codepoint: event.codepoint, composing: false };
        await this.event(record, { type: "key", payload: { ...payload, action: "press" } });
        await this.event(record, { type: "key", payload: { ...payload, text: "", action: "release" } });
      }
      return { ok: true };
    } catch (err) { return failure(err); }
  }

  private async event(record: RexSeatRecord, event: { type: string; payload: Record<string, unknown> }): Promise<void> {
    await this.rpc.call("block.event", { session_id: record.sessionId, block_id: record.blockId, event });
  }

  // --- Screen ---

  /** The end of a terminal's text, at least `rows` lines of it when it has them, without Rex's trailing blank screen rows. */
  private async readTail(record: RexSeatRecord, rows: number, args: Record<string, unknown>): Promise<string[]> {
    const lines = (text: string) => text.split(/\r?\n/).map((line) => line.trimEnd());
    const first = await this.block<RexRead>(record, "format", { ...args, max_bytes: READ_BYTES });
    if (!first.id || !first.total) return lines(first.content);
    for (let want = READ_BYTES; ; want *= 4) {
      const start = Math.max(0, first.total - want);
      let text = "";
      for (let offset = start; offset < first.total;) {
        const part = await this.block<{ data: string }>(record, "blob_read", { id: first.id, offset, max_bytes: CHUNK_BYTES });
        if (!part.data) throw new RexRpcError("protocol_error", "Rex returned an empty part of a terminal's text");
        text += part.data;
        offset += Buffer.byteLength(part.data);
      }
      // A read that starts inside the text starts inside a line.
      const found = start > 0 ? lines(text).slice(1) : lines(text);
      if (start === 0 || found.length >= rows) return found;
    }
  }

  /** `above` lines of history and the screen. Rex gives no separate screen, so the screen is the last `rows` lines. */
  private async read(target: string, above: number, opts: ReadOptions = {}): Promise<string | null> {
    try {
      const { record } = await this.requireRunning(target);
      const size = await this.block<{ rows: number }>(record, "size");
      const count = size.rows + Math.max(0, Math.floor(above));
      let tail = (await this.readTail(record, count, opts.escapeSequences && !opts.joinWrappedLines ? { format: "vt" } : {})).slice(-count);
      if (opts.joinWrappedLines) {
        const joined = joinedTail(tail, await this.readTail(record, count, { unwrap: true }));
        tail = opts.escapeSequences ? (await this.readTail(record, count, { unwrap: true, format: "vt" })).slice(-joined.length) : joined;
      }
      return tail.join("\n") || null;
    } catch { return null; }
  }

  override async capturePaneContent(paneId: string, lines = 20, opts?: ReadOptions): Promise<string | null> { return this.read(paneId, lines, opts); }
  override async capturePaneScreen(paneId: string, opts?: ReadOptions): Promise<string | null> { return this.read(paneId, 0, opts); }
  override async capturePaneHistory(paneTarget: string): Promise<string | null> { return this.read(paneTarget, 10_000); }

  override async capturePanesContent(targets: string[], lines = 20, now: () => Date = () => new Date()): Promise<Map<string, PaneCapture> | null> {
    try {
      return new Map(await Promise.all(targets.map(async (target): Promise<[string, PaneCapture]> => {
        const seat = await this.running(target);
        if (!seat) return [target, { text: null, capturedAt: now(), missing: true }];
        const text = await this.read(target, lines);
        return [target, { text, capturedAt: now(), pane: { id: seat.record.blockId, pid: seat.processes.child?.pid ?? 0 } }];
      })));
    } catch { return null; }
  }

  // --- Processes ---

  override async getPanePid(paneId: string): Promise<number | null> {
    return (await this.running(paneId).catch(() => null))?.processes.child?.pid ?? null;
  }

  override async getPaneCommand(paneId: string): Promise<string | null> {
    const seat = await this.running(paneId).catch(() => null);
    return seat && foregroundName(seat.processes);
  }

  /** A terminal whose program ended, or that Rex no longer has. An unreadable one isn't known to be dead. */
  override async isPaneDead(paneId: string): Promise<boolean> {
    try { return !await this.running(paneId); } catch { return false; }
  }

  override async readAllPaneProcesses(): Promise<Map<string, { pid: number | null; command: string | null; dead?: boolean }> | null> {
    try {
      return new Map(await Promise.all((await this.allRunning()).map(async ({ record, processes }): Promise<[string, { pid: number | null; command: string | null; dead: boolean }]> =>
        [record.blockId, { pid: processes.child?.pid ?? null, command: await foregroundName(processes), dead: false }])));
    } catch { return null; }
  }

  /** Rex keeps no time of last output. This uses the agent's own last status report, or the start. */
  override async readAllSessionWindows(): Promise<Map<string, { activity: number; size: string }> | null> {
    try {
      return new Map(await Promise.all((await this.allRunning()).map(async ({ record, processes }): Promise<[string, { activity: number; size: string }]> => {
        const [size, status] = await Promise.all([this.block<{ columns: number; rows: number }>(record, "size"),
          this.block<{ records: { updated_at: string }[] | null }>(record, "program_status")]);
        const activity = Math.max(Date.parse(record.createdAt), ...(status.records ?? []).map((entry) => Date.parse(entry.updated_at)));
        return [record.seat, { activity: Math.floor(activity / 1000), size: `${size.columns}x${size.rows}:${record.blockId}:${processes.child?.pid ?? 0}` }];
      })));
    } catch { return null; }
  }

  override async readAllSessionWindowActivity(): Promise<Map<string, number> | null> {
    const windows = await this.readAllSessionWindows();
    return windows && new Map([...windows].map(([seat, { activity }]) => [seat, activity]));
  }

  override async getDefaultShell(): Promise<string | null> { return process.env["SHELL"] || "/bin/sh"; }
  /** Null (not readable): `rig down` then closes the terminal without first signalling the agent. */
  override async paneTerminal(_pane: string): Promise<PaneTerminal | null> { return null; }
  override async listClients(): Promise<[]> { return []; }
  override async isPaneInMode(): Promise<boolean | null> { return false; }
  override async cancelPaneMode(): Promise<TmuxResult> { return { ok: true }; }

  // --- Options and environment, which Rex has no place for ---

  /** `@` options are OpenRig's own marks on a session; tmux's display options have no meaning here. */
  override async setSessionOption(name: string, key: string, value: string): Promise<TmuxResult> {
    const record = this.store.find(targetKey(name));
    if (!record) return { ok: false, code: "session_not_found", message: `can't find session: ${name}` };
    if (key.startsWith("@")) this.store.save({ ...record, options: { ...record.options, [key]: value } });
    return { ok: true };
  }

  override async getSessionOption(name: string, key: string): Promise<string | null> {
    return this.store.find(targetKey(name))?.options[key] ?? null;
  }

  override async setServerOption(): Promise<TmuxResult> { return { ok: true }; }
  override async showServerOption(): Promise<string | null> { return null; }

  override async getSessionEnv(session: string, key: string): Promise<string | undefined> {
    const seat = targetKey(session);
    return this.seatEnv.get(seat)?.get(key) ?? this.store.find(seat)?.identity[key];
  }

  override async setSessionEnv(session: string, key: string, value: string): Promise<void> {
    const seat = targetKey(session);
    this.seatEnv.set(seat, (this.seatEnv.get(seat) ?? new Map<string, string>()).set(key, value));
    const record = this.store.find(seat);
    if (record && (IDENTITY as readonly string[]).includes(key)) this.store.save({ ...record, identity: { ...record.identity, [key]: value } });
  }

  override async unsetSessionEnv(session: string, key: string): Promise<void> { this.seatEnv.get(targetKey(session))?.delete(key); }

  override async hasSessionEnvBatch(session: string, names: readonly string[]): Promise<Record<string, boolean | null>> {
    const env = this.seatEnv.get(targetKey(session));
    // After a daemon restart the values are gone from here (they're still in the seat): unknown, not absent.
    return Object.fromEntries(names.map((name) => [name, env ? !!env.get(name)?.trim() : null]));
  }

  override async hasSessionEnv(session: string, name: string): Promise<boolean | null> {
    return (await this.hasSessionEnvBatch(session, [name]))[name]!;
  }

  // --- Refused: replacing the agent in its terminal ---

  override async setRemainOnExit(): Promise<TmuxResult> { return this.refuseInPlace(); }
  override async respawnPane(): Promise<TmuxResult> { return this.refuseInPlace(); }
  override async swapRuntimeSwitchPanes(): Promise<TmuxResult> { return this.refuseInPlace(); }
  override async adoptRuntimeSwitchStaging(): Promise<TmuxResult> { return this.refuseInPlace(); }
  private refuseInPlace(): TmuxResult { return { ok: false, code: "not_supported_on_rex", message: IN_PLACE }; }
}
