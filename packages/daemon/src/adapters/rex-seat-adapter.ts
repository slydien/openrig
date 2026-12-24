// Seat terminal backend for Rex (`terminal.backend = "rex"`): each seat runs directly in a Rex terminal (a "block"), with no
// tmux underneath, in its own tab of its rig's Rex session. Rex pastes without submitting, as tmux does, so this replaces
// only the terminal primitives of TmuxAdapter: its typing guard, launch staging and delivery checks apply unchanged.
//
// A seat's place is a pane with OpenRig's own name (`%N`, in rex_seats), so what works on a tmux pane works here: the pane
// stays when the Rex terminal behind it is replaced (handover) or exchanged with another seat's (`set-runtime`).

import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { SEAT_ENV_KEYS_VAR } from "../domain/seat-env.js";
import { SEAT_FOLDER_ENV_NAMES } from "../domain/seat-launch-environment.js";
import type { SeatAgentStatus, SeatTerminalBackend, TerminalBackendKind } from "../domain/terminal-backend.js";
import { RexRpcClient, RexRpcError, type RexRpc } from "./rex-rpc.js";
import { createSeatEnvironmentPipe, seatEnvironmentScript, seatShellCommand } from "./rex-seat-environment.js";
import { endTerminalProcesses, isRunning, processIdentity } from "./rex-seat-process.js";
import type { RexSeatRecord, RexSeatStore } from "./rex-seat-store.js";
import {
  classifyWriteError,
  TmuxAdapter,
  type PaneCapture,
  type PaneTerminal,
  type ProcessLimitsMode,
  type SeatEnvironmentReconciliation,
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
const IDENTITY: readonly string[] = ["OPENRIG_NODE_ID", "OPENRIG_SESSION_NAME", "OPENRIG_RUNTIME", "OPENRIG_OCCUPANT_GENERATION",
  "OPENRIG_HANDOVER_FORK_STAGE", "OPENRIG_HANDOVER_FORK_PANE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", SEAT_ENV_KEYS_VAR, ...SEAT_FOLDER_ENV_NAMES];
/** tmux's option that keeps a pane whose program ended, so the next agent can start in it. */
const HOLD = "remain-on-exit";

interface RexProcess { pid: number; name: string; cwd?: string }
interface RexProcesses { last_exit: { exit_code: number } | null; child?: RexProcess | null; foreground?: RexProcess | null }
interface RexStatus { state: string; kind?: string; msg?: string; title?: string; app?: string; id?: string; updated_at: string; owner?: { pid: number } | null }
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

const identityOf = (env: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(IDENTITY.flatMap((key) => env[key] ? [[key, env[key]]] : []));

/** The seat a terminal belongs to: a replacement being prepared has a session name of its own, without a rig. */
function ownerOf({ seat, identity }: Pick<RexSeatRecord, "seat" | "identity">): string {
  return seat.includes("@") ? seat : identity["OPENRIG_SESSION_NAME"] ?? seat;
}
function rigOf(record: Pick<RexSeatRecord, "seat" | "identity">): string { const owner = ownerOf(record); return owner.slice(owner.lastIndexOf("@") + 1); }
function tabLabel(record: Pick<RexSeatRecord, "seat" | "identity">): string {
  const owner = ownerOf(record);
  const name = owner.includes("@") ? owner.slice(0, owner.lastIndexOf("@")) : owner;
  return (owner === record.seat ? name : `${name} (replacing)`).slice(0, LABEL_MAX);
}

/** A tmux-style target (`=seat:`, `seat:0.0`, `seat`, `%N`, `block:<uuid>`) as a seat name, pane or block id. */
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
    // The one command TmuxAdapter runs that isn't tmux's: a signal to a seat's process, or to its foreground group.
    super(async (command) => {
      const [, signal, pid] = /^kill -(TERM|HUP|KILL) (-?\d+)$/.exec(command) ?? [];
      if (!pid) throw new Error(`not available on the Rex terminal backend: ${command.split(" ").slice(0, 2).join(" ")}`);
      try { process.kill(Number(pid), `SIG${signal}`); }
      catch (err) { throw (err as NodeJS.ErrnoException).code === "ESRCH" ? new Error(`kill: (${pid}) - No such process`) : err; }
      return "";
    });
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
   *  can't be read. A program that ended leaves its terminal, with `last_exit` set. A tab closed with undo is gone here
   *  while its agent still runs: `closeTerminal` ends that one before the seat's record goes or another agent starts. */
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

  /** The seat's terminal while its program runs, or while an in-place replacement holds it for the next one. */
  private async present(target: string): Promise<LiveSeat | null> {
    const seat = await this.observe(this.store.find(targetKey(target)));
    return seat && (!seat.processes.last_exit || seat.record.options[HOLD] === "on") ? seat : null;
  }

  /** As tmux does, a missing session is an error whose text says so. */
  private async requirePresent(target: string): Promise<LiveSeat> {
    const seat = await this.present(target);
    if (!seat) throw new Error(`can't find session: ${targetKey(target)}`);
    return seat;
  }

  private async allPresent(): Promise<LiveSeat[]> {
    return (await Promise.all(this.store.all().map((record) => this.present(record.blockId)))).filter((seat): seat is LiveSeat => !!seat);
  }

  // --- Server and sessions ---

  override async startServer(): Promise<TmuxResult> {
    if (process.platform === "win32") return { ok: false, code: "rex_unavailable", message: "The Rex terminal backend needs macOS or Linux." };
    try { await this.rpc.ensureServerRunning(); return { ok: true }; }
    catch (err) { return failure(err); }
  }

  override async probeSession(name: string): Promise<SessionProbe> {
    try { return { state: await this.present(name) ? "present" : "absent" }; }
    catch (err) { return { state: "transport_unavailable", cause: (err as Error).message }; }
  }

  override async hasSession(name: string): Promise<boolean> { return (await this.probeSession(name)).state === "present"; }

  override async listSessions(): Promise<TmuxSession[]> {
    try {
      return (await this.allPresent()).map(({ record }) => ({ name: record.seat, windows: 1,
        created: String(Math.floor(Date.parse(record.createdAt) / 1000)), attached: false }));
    } catch { return []; }
  }

  override async listWindows(name: string): Promise<TmuxWindow[]> {
    const { record } = await this.requirePresent(name);
    return [{ index: 0, name: tabLabel(record), panes: 1, active: true }];
  }

  override async listSessionWindows(name: string): Promise<TmuxWindow[]> { return this.listWindows(name); }

  override async listPanes(target: string): Promise<TmuxPane[]> {
    const { record, processes } = await this.requirePresent(target);
    const size = await this.block<{ columns: number; rows: number }>(record, "size");
    return [{ id: record.pane, index: 0, cwd: processes.foreground?.cwd ?? processes.child?.cwd ?? "", width: size.columns, height: size.rows, active: true }];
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
      const pane = await this.inRigOrder(rigOf({ seat: name, identity: env }), () => this.startSeat(name, cwd, env));
      if (this.deliveryGuard && nodeId) {
        this.deliveryGuard.noteFreshLifecyclePane(nodeId, pane);
        this.freshManaged.set(name, { nodeId, pane });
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
    // Says why no server answers (Rex missing, or one that didn't start) and what to do about it.
    await this.rpc.ensureServerRunning();
    const previous = this.store.find(seat);
    if (previous) {
      const kept = await this.observe(previous);
      if (kept && !kept.processes.last_exit) throw new Error(`duplicate session: ${seat}`);
      await this.closeLeftover(previous);
    }
    const pane = this.store.newPane();
    // Empty capture settings, as on tmux: the server's inherited ones must not override config.json in the seat.
    await this.launch({ seat, pane, cwd, options: { "@rigged_session_name": seat },
      env: { OPENRIG_TRANSCRIPTS_LINES: "", OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS: "", OPENRIG_SESSION_NAME: seat, ...env } });
    return pane;
  }

  /** Start a shell (or `command`) with `env` in a new Rex terminal and record it as `seat`'s: in the rig's session, or
   *  beside `beside` in the same tab. */
  private async launch({ seat, pane, cwd, env, options, command, beside }: { seat: string; pane: string; cwd?: string; env: Record<string, string>;
    options: Record<string, string>; command?: string; beside?: RexSeatRecord }): Promise<void> {
    const instanceId = await this.rpc.instanceId();
    const identity = identityOf(env);
    const script = seatEnvironmentScript(env);
    const shell = (await this.getDefaultShell())!;
    const pipe = await createSeatEnvironmentPipe(this.pipeDir);
    try {
      const label = tabLabel({ seat, identity });
      const layout = { block: { flavor: FLAVOR, label, options: {
        shell: "none", command: seatShellCommand(pipe.path, shell, command === shell ? undefined : command), ...(cwd ? { cwd } : {}), size: this.size,
        // The terminal stays when its program ends, so an exit and a closed tab can be told apart.
        exit: { on_completion: false },
      } } };
      const { sessionId, blockId } = beside ? await this.openBeside(beside, layout) : await this.openTab(rigOf({ seat, identity }), label, layout);
      const record: RexSeatRecord = { seat, pane, sessionId, blockId, instanceId, root: null, createdAt: new Date().toISOString(), options, identity };
      this.store.save(record);
      try {
        await pipe.deliver(script, this.launchTimeoutMs);
        // Before any agent is started in it: from here on, a tab closed with undo can't hide the agent.
        const { child } = await this.block<RexProcesses>(record, "process");
        if (child) record.root = await processIdentity(child.pid);
        this.store.save(record);
      } catch (err) {
        await this.closeTerminal(record);
        throw new Error(`The seat's shell didn't get its OpenRig environment, so its terminal was closed: ${(err as Error).message}`);
      }
      this.seatEnv.set(seat, new Map(Object.entries(env)));
    } finally { await pipe.discard(); }
  }

  /** A tab in the rig's session, which is made with it when the rig has none. The person's current tab stays in front. */
  private async openTab(rig: string, label: string, layout: object): Promise<{ sessionId: string; blockId: string }> {
    const known = this.store.rigSession(rig);
    if (known) {
      try {
        const made = await this.rpc.call<{ block_ids: string[] }>("session.new_window", { session_id: known, window_label: label, layout, focus: false });
        return { sessionId: known, blockId: made.block_ids[0]! };
      } catch (err) { if (!(err instanceof RexRpcError) || err.kind !== "session_not_found") throw err; }
    }
    const made = await this.rpc.call<{ session_id: string; initial_windows: { block_ids: string[] }[] }>("session.create",
      { label: rig.slice(0, LABEL_MAX), initial_windows: [{ window_label: label, layout }] });
    this.store.setRigSession(rig, made.session_id);
    return { sessionId: made.session_id, blockId: made.initial_windows[0]!.block_ids[0]! };
  }

  /** In the tab of a terminal about to be closed, so whoever is looking at the seat stays there. */
  private async openBeside({ sessionId, blockId }: RexSeatRecord, layout: object): Promise<{ sessionId: string; blockId: string }> {
    const made = await this.rpc.call<{ block_ids: string[] }>("session.new_split",
      { session_id: sessionId, anchor_id: blockId, direction: "vertical", side: "after", layout, focus: true });
    return { sessionId, blockId: made.block_ids[0]! };
  }

  /** Before a seat starts again: close the tab its last run left, unless someone is using the shell Rex restored in it. */
  private async closeLeftover(record: RexSeatRecord): Promise<void> {
    if (record.instanceId !== await this.rpc.instanceId()) {
      try {
        const { child, foreground } = await this.block<RexProcesses>(record, "process");
        if (child && foreground && child.pid !== foreground.pid) {
          if (record.root) await endTerminalProcesses(record.root);
          this.store.remove(record.blockId);
          return;
        }
      } catch (err) { if (!isAbsent(err)) throw err; }
    }
    await this.closeTerminal(record);
  }

  /** End the program in this terminal and close it, and the rig's session once no tab is left in it. Only the seat's own
   *  terminal: the person may have put others in the same tab. The program is ended by its process, not by closing the
   *  terminal, which Rex can't do while a tab closed with undo hides it. If it can't be ended, the record stays. */
  private async closeTerminal(record: RexSeatRecord): Promise<void> {
    if (record.root) await endTerminalProcesses(record.root);
    await this.closeBlock(record);
    this.store.remove(record.blockId);
    this.seatEnv.delete(record.seat);
    if (this.store.rigSession(rigOf(record)) !== record.sessionId) return;
    try {
      const view = await this.rpc.call<{ windows?: unknown[] | null }>("session.view", { session_id: record.sessionId });
      if (!view.windows?.length) await this.rpc.call("session.destroy", { session_id: record.sessionId });
    } catch { /* an empty session left behind does no harm */ }
  }

  private async closeBlock({ sessionId, blockId }: RexSeatRecord): Promise<void> {
    try { await this.rpc.call("block.close", { session_id: sessionId, block_id: blockId }); }
    catch (err) { if (!isAbsent(err)) throw err; }
  }

  override async killSession(name: string, beforeEffect?: () => void | Promise<void>,
    options?: { onlyPane: string; staging?: true }): Promise<TmuxResult> {
    let stopPhase: StopPhase = "none";
    if (!this.deliveryGuard && (beforeEffect || (options && !options.staging))) {
      return { ok: false, code: "guard_unavailable", message: "Checked stop requires the delivery guard.", stopPhase };
    }
    const result = await this.guardedInput(name, async (_pane, beforeWrite) => {
      try {
        const { record } = await this.requirePresent(name);
        if (options && options.onlyPane !== record.pane) {
          return { ok: false, code: "guard_target_changed", message: "The expected terminal no longer matches the stop target; nothing was stopped." };
        }
        return await this.inRigOrder(rigOf(record), async () => {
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
      // Rex shows nothing running there, but its tab may still show an ended program or, after a Rex restart, an empty
      // shell; and an agent in a tab closed with undo still runs. That one must end for this to be a stop.
      const left = this.store.find(targetKey(name));
      try { if (left) await this.inRigOrder(rigOf(left), () => this.closeLeftover(left)); }
      catch (err) { return { ...failure(err), stopPhase: "kill_attempted" } as TmuxResult; }
    }
    return beforeEffect || !result.ok ? { ...result, stopPhase } : result;
  }

  // --- Input ---

  protected override async sendTextUnchecked(target: string, text: string, beforeWrite: () => void, bracketed = true,
    policy?: { beforePaste: () => Promise<void>; afterPaste: () => Promise<void> }): Promise<TmuxResult> {
    try {
      const { record } = await this.requirePresent(target);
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
      const { record } = await this.requirePresent(target);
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
      const { record } = await this.requirePresent(target);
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
        const seat = await this.present(target);
        if (!seat) return [target, { text: null, capturedAt: now(), missing: true }];
        const text = await this.read(target, lines);
        return [target, { text, capturedAt: now(), pane: { id: seat.record.pane, pid: seat.processes.child?.pid ?? 0 },
          agentStatus: await this.agentStatus(seat) }];
      })));
    } catch { return null; }
  }

  // --- Processes ---

  override async getPanePid(paneId: string): Promise<number | null> {
    return (await this.present(paneId).catch(() => null))?.processes.child?.pid ?? null;
  }

  override async getPaneCommand(paneId: string): Promise<string | null> {
    const seat = await this.present(paneId).catch(() => null);
    return seat && foregroundName(seat.processes);
  }

  /** A terminal whose program ended, or that Rex no longer has. An unreadable one, or one in a tab closed with undo whose
   *  program still runs, isn't dead. */
  override async isPaneDead(paneId: string): Promise<boolean> {
    try {
      const record = this.store.find(targetKey(paneId));
      const seat = await this.observe(record);
      return seat ? !!seat.processes.last_exit : !(record?.root && await isRunning(record.root));
    } catch { return false; }
  }

  /** What the agent in front last reported about itself (OSC 7501); null when it reported nothing. A report outlives the
   *  program that made it, so only the foreground program's own counts. */
  private async agentStatus({ record, processes }: LiveSeat): Promise<SeatAgentStatus | null> {
    const { records } = await this.block<{ records: RexStatus[] | null }>(record, "program_status");
    const status = records?.find((entry) => !entry.id && entry.owner?.pid === processes.foreground?.pid);
    if (!status) return null;
    const state = (["working", "done", "blocked", "error"] as const).find((known) => known === status.state) ?? "idle";
    return { state, ...(status.app ? { app: status.app } : {}), kind: status.kind ?? null, ...(status.msg ? { msg: status.msg } : {}),
      ...(status.title ? { title: status.title } : {}), turn: 0, statusMs: Date.parse(status.updated_at) };
  }

  override async readAllPaneProcesses(): Promise<Map<string, { pid: number | null; command: string | null; dead?: boolean }> | null> {
    try {
      return new Map(await Promise.all((await this.allPresent()).map(async ({ record, processes }): Promise<[string, { pid: number | null; command: string | null; dead: boolean }]> =>
        [record.pane, { pid: processes.child?.pid ?? null, command: await foregroundName(processes), dead: !!processes.last_exit }])));
    } catch { return null; }
  }

  /** Rex keeps no time of last output, so this is what the agent says: active now while it reports work, and since its
   *  last report otherwise. A seat whose program reports nothing has no entry, so its screen is read on every sweep. */
  override async readAllSessionWindows(): Promise<Map<string, { activity: number; size: string }> | null> {
    try {
      const seats = await Promise.all((await this.allPresent()).map(async (seat): Promise<[string, { activity: number; size: string }] | null> => {
        const [size, status] = await Promise.all([this.block<{ columns: number; rows: number }>(seat.record, "size"), this.agentStatus(seat)]);
        return status && [seat.record.seat, { activity: Math.floor((status.state === "working" ? Date.now() : status.statusMs!) / 1000),
          size: `${size.columns}x${size.rows}:${seat.record.blockId}:${seat.processes.foreground?.pid ?? 0}` }];
      }));
      return new Map(seats.filter((entry) => entry !== null));
    } catch { return null; }
  }

  override async readAllSessionWindowActivity(): Promise<Map<string, number> | null> {
    const windows = await this.readAllSessionWindows();
    return windows && new Map([...windows].map(([seat, { activity }]) => [seat, activity]));
  }

  override async getDefaultShell(): Promise<string | null> { return process.env["SHELL"] || "/bin/sh"; }
  /** The Rex terminal behind the pane, and the Rex server run that has it. */
  override async paneTerminal(pane: string): Promise<PaneTerminal | null> {
    const seat = await this.present(pane).catch(() => null);
    return seat && { sessionId: seat.record.blockId, sessionName: seat.record.seat, server: { pid: "rex", start: seat.record.instanceId } };
  }
  override async standbyPaneIdentity({ session, pane, nodeId }: { session: string; pane: string; nodeId: string }, dead: boolean): Promise<string | null> {
    const seat = await this.present(pane).catch(() => null);
    if (!seat || seat.record.seat !== session || seat.record.identity["OPENRIG_NODE_ID"] !== nodeId || !!seat.processes.last_exit !== dead) return null;
    return `${seat.record.blockId}|${seat.record.instanceId}|${seat.record.pane}`;
  }
  override async listClients(): Promise<[]> { return []; }
  /** Rex reads each agent's own reports, so none is relayed to it. */
  override async listSessionClientTerminals(): Promise<[]> { return []; }
  /** The Rex session the seat's tab is in now. */
  async rexSessionOf(seat: string): Promise<string | null> { return (await this.present(seat).catch(() => null))?.record.sessionId ?? null; }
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
    const record = this.store.find(targetKey(session));
    return record ? this.seatEnv.get(record.seat)?.get(key) ?? record.identity[key] : undefined;
  }

  override async setSessionEnv(session: string, key: string, value: string): Promise<void> {
    const record = this.store.find(targetKey(session));
    if (!record) throw new Error(`can't find session: ${session}`);
    // Without a map (this daemon didn't start the seat) most of its environment is unknown, and one value doesn't change that.
    this.seatEnv.get(record.seat)?.set(key, value);
    if (IDENTITY.includes(key)) this.store.save({ ...record, identity: { ...record.identity, [key]: value } });
  }

  override async unsetSessionEnv(session: string, key: string): Promise<void> {
    const record = this.store.find(targetKey(session));
    if (!record) return;
    this.seatEnv.get(record.seat)?.delete(key);
    const { [key]: _removed, ...identity } = record.identity;
    this.store.save({ ...record, identity });
  }

  override async hasSessionEnvBatch(session: string, names: readonly string[]): Promise<Record<string, boolean | null>> {
    const env = this.seatEnv.get(this.store.find(targetKey(session))?.seat ?? "");
    // After a daemon restart the values are gone from here (they're still in the seat): unknown, not absent.
    return Object.fromEntries(names.map((name) => [name, env ? !!env.get(name)?.trim() : null]));
  }

  override async hasSessionEnv(session: string, name: string): Promise<boolean | null> {
    return (await this.hasSessionEnvBatch(session, [name]))[name]!;
  }

  // --- Replacing the agent in its terminal ---

  override async setRemainOnExit(pane: string, on: boolean): Promise<TmuxResult> {
    return this.restorePaneOption(pane, HOLD, on ? "on" : "off");
  }

  override async getPaneLocalOption(pane: string, option: string): Promise<string | null | undefined> {
    const record = this.store.find(targetKey(pane));
    return record ? record.options[option] ?? null : undefined;
  }

  override async restorePaneOption(pane: string, option: string, value: string | null): Promise<TmuxResult> {
    const record = this.store.find(targetKey(pane));
    if (!record) return { ok: false, code: "session_not_found", message: `can't find pane: ${pane}` };
    const { [option]: _previous, ...options } = record.options;
    this.store.save({ ...record, options: value === null ? options : { ...options, [option]: value } });
    return { ok: true };
  }

  /** Rex can't start a program in a terminal whose own has ended. The successor gets a new one in the same tab and the
   *  seat's pane, and the old one is closed: its text goes from Rex, and stays in the seat's transcript. */
  override async respawnPane(paneTarget: string, command?: string, opts?: { cwd?: string; env?: Record<string, string>;
    launchEnv?: Record<string, string>; seatEnvironment?: SeatEnvironmentReconciliation }): Promise<TmuxResult> {
    return this.guardedInput(paneTarget, async (target, beforeWrite) => {
      const found = this.store.find(targetKey(target));
      if (!found) return { ok: false, code: "session_not_found", message: `can't find pane: ${target}` };
      return this.inRigOrder(rigOf(found), async () => {
        try {
          const record = this.store.find(found.pane);
          if (!record || !await this.isPaneDead(record.pane)) return { ok: false as const, code: "pane_active", message: `pane ${found.pane} still active; nothing was started in it` };
          const known = this.seatEnv.get(record.seat);
          if (!known && !opts?.env) {
            return { ok: false as const, code: "seat_environment_unknown", message: `This daemon didn't start ${record.seat}, so it can't give a replacement in the same terminal the seat's environment; nothing was started. Restart the seat instead.` };
          }
          const env: Record<string, string> = { ...record.identity, ...Object.fromEntries(known ?? []) };
          for (const key of opts?.seatEnvironment?.remove ?? []) delete env[key];
          Object.assign(env, opts?.seatEnvironment?.set, opts?.launchEnv, opts?.env);
          const { [HOLD]: _held, ...options } = record.options;
          // Still there when its program ended by itself; gone when the person closed the tab.
          const beside = await this.observe(record);
          beforeWrite();
          try {
            await this.launch({ seat: record.seat, pane: record.pane, options, env, ...(opts?.cwd ? { cwd: opts.cwd } : {}), ...(command ? { command } : {}),
              ...(beside ? { beside: beside.record } : {}) });
          } catch (err) {
            // Closing the failed terminal dropped both; the next try needs them.
            this.store.save(record);
            if (known) this.seatEnv.set(record.seat, known);
            throw err;
          }
          if (beside) await this.closeBlock(beside.record).catch(() => { /* an ended program's text left in the tab does no harm */ });
          const seat = this.deliveryGuard?.maybeTarget(paneTarget);
          if (seat && this.deliveryGuard!.ownsLifecycle(seat.nodeId)) this.deliveryGuard!.noteFreshLifecyclePane(seat.nodeId, record.pane);
          return { ok: true as const };
        } catch (err) { return failure(err); }
      });
    }, false, "respawn");
  }

  /** Only the terminals are exchanged. Each session name keeps its environment, as on tmux: the switch then reads the
   *  successor's folder values from the staging name and copies them to the seat (`recordSuccessorFolderEnv`). */
  override async swapRuntimeSwitchPanes(input: { nodeId: string; stagingSession: string; canonicalSession: string; canonicalPane: string; stagedPane: string }): Promise<TmuxResult> {
    try {
      const created = this.freshManaged.get(input.stagingSession);
      if (this.deliveryGuard?.maybeTarget(input.stagingSession)) throw new Error("The staging session is now another seat's; nothing was exchanged.");
      if (this.deliveryGuard && (!this.deliveryGuard.ownsLifecycle(input.nodeId) || created?.nodeId !== input.nodeId || created.pane !== input.stagedPane)) {
        throw new Error("A runtime switch exchange requires the seat's lifecycle lease and its own staging pane.");
      }
      const changed = "The seat's or the staging session's pane changed; nothing was exchanged.";
      const both = await Promise.all([this.present(input.canonicalSession), this.present(input.stagingSession)]);
      if (both.some((seat) => seat?.record.identity["OPENRIG_NODE_ID"] !== input.nodeId)) throw new Error(changed);
      this.deliveryGuard?.checkInput(input.nodeId);
      const exchanged = this.store.exchange({ seat: input.canonicalSession, pane: input.canonicalPane }, { seat: input.stagingSession, pane: input.stagedPane });
      if (!exchanged) throw new Error(changed);
      // The staging session now holds the other pane; its retirement (or a rollback) addresses that one.
      this.freshManaged.set(input.stagingSession, { nodeId: input.nodeId, pane: input.canonicalPane });
      await Promise.all(exchanged.map((record) => this.relabel(record).catch(() => { /* a stale tab name does no harm */ })));
      return { ok: true };
    } catch (error) {
      return { ok: false, code: "runtime_switch_target_changed", message: (error as Error).message };
    }
  }

  /** Name a terminal, and the tab it's in, after the seat that has it now. */
  private async relabel(record: RexSeatRecord): Promise<void> {
    const at = { session_id: record.sessionId, label: tabLabel(record) };
    const { blocks } = await this.rpc.call<{ blocks: { block_id: string; window_id?: string | null }[] | null }>("session.list_blocks", { session_id: record.sessionId });
    const window = blocks?.find((block) => block.block_id === record.blockId)?.window_id;
    await this.rpc.call("session.set_block_label", { ...at, block_id: record.blockId });
    if (window) await this.rpc.call("session.set_window_label", { ...at, window_id: window });
  }

  override async setRuntimeSwitchEnvironment(session: string, runtime: string, generation: string): Promise<TmuxResult> {
    return this.guardedInput(session, async (pane, beforeWrite) => {
      beforeWrite();
      try {
        await this.setSessionEnv(pane, "OPENRIG_RUNTIME", runtime);
        await this.setSessionEnv(pane, "OPENRIG_OCCUPANT_GENERATION", generation);
        return { ok: true };
      } catch (err) { return failure(err); }
    });
  }
}
