// Native herdr-core (`hc`) seat terminal backend.
// Extends TmuxAdapter and implements SeatTerminalBackend so every existing OpenRig daemon
// service (NodeLauncher, Reconciler, SessionTransport, SeatActivityService, Handover,
// TranscriptCapture, and all RuntimeAdapters) can run seats natively inside herdr-core
// without tmux — while keeping TmuxAdapter available behind `terminal.backend = "tmux"`.

import os from "node:os";
import type { SeatAgentStatus, SeatTerminalBackend, TerminalBackendKind } from "../domain/terminal-backend.js";
import {
  HerdrCoreRpcClient,
  HerdrCoreRpcError,
  type HerdrCoreListResult,
  type HerdrCoreReadResult,
  type HerdrCoreRpcTransport,
  type HerdrCoreSendResult,
  type HerdrCoreTerminal,
} from "./herdr-core-rpc.js";
import {
  TmuxAdapter,
  type PaneCapture,
  type ProcessLimitsMode,
  type SeatEnvironmentReconciliation,
  type SessionProbe,
  type TmuxClient,
  type TmuxPane,
  type TmuxResult,
  type TmuxSession,
  type TmuxShellCommandOptions,
  type TmuxWindow,
} from "./tmux.js";

const TMUX_KEY_TO_HC: Readonly<Record<string, string>> = {
  Enter: "enter",
  KPenter: "enter",
  Escape: "esc",
  Tab: "tab",
  BTab: "shift+tab",
  Space: "space",
  BSpace: "backspace",
  DC: "delete",
  Up: "up",
  Down: "down",
  Left: "left",
  Right: "right",
  Home: "home",
  End: "end",
  PPage: "pageup",
  PageUp: "pageup",
  NPage: "pagedown",
  PageDown: "pagedown",
};

/** Translate a tmux key token (e.g. `Enter`, `C-c`, `M-x`, `BTab`) to herdr-core's `terminal.keys` vocabulary. */
export function translateTmuxKeyToHc(key: string): string {
  if (TMUX_KEY_TO_HC[key]) return TMUX_KEY_TO_HC[key]!;
  if (/^C-[A-Za-z\[\]\\^_]$/.test(key)) return `ctrl+${key.slice(2).toLowerCase()}`;
  if (/^M-[A-Za-z0-9]$/.test(key)) return `alt+${key.slice(2).toLowerCase()}`;
  if (/^S-(Up|Down|Left|Right|Tab)$/.test(key)) return `shift+${key.slice(2).toLowerCase()}`;
  if (/^F\d{1,2}$/.test(key)) return key.toLowerCase();
  return key;
}

/** Normalize a tmux-formatted target (`=seat:`, `seat:0.0`, `t7`, `ai-dev/t7`) into a bare lookup key. */
function cleanTarget(target: string): string {
  let t = target.trim();
  if (t.startsWith("=")) t = t.slice(1);
  if (t.endsWith(":")) t = t.slice(0, -1);
  // Strip window.pane suffix only when it is not part of a remote machine/address (`host/t7`).
  const colon = t.lastIndexOf(":");
  if (colon > 0 && /^\d+(?:\.\d+)?$/.test(t.slice(colon + 1))) {
    t = t.slice(0, colon);
  }
  return t;
}

/** Whether a string already looks like a herdr-core terminal address (`t7`, `t12b`, or `machine/t7`). */
export function isHerdrCoreAddress(value: string): boolean {
  return /^(?:[A-Za-z0-9._-]+\/)?t\d+[a-z]*$/.test(value);
}

/**
 * The program in a terminal's foreground, as tmux's pane_current_command would name it: herdr-core's
 * `foreground.name` (the OS process name), else the basename of the foreground's argv[0], else of the terminal's own
 * argv[0]. Callers match exact names (`claude`, `agy`, `bash`), so a fallback never returns a path.
 */
export function foregroundCommand(term: Pick<HerdrCoreTerminal, "foreground" | "argv">): string | null {
  const fg = term.foreground;
  if (fg?.name) return fg.name;
  const argv0 = fg?.argv?.[0] || term.argv?.[0];
  return argv0 ? argv0.slice(argv0.lastIndexOf("/") + 1) || null : null;
}

/** Encode a tmux session option key (`@rigged_session_name`) as a safe herdr-core label key. */
function optionLabelKey(option: string): string {
  return `openrig.opt.${option.replace(/^@/, "")}`;
}

export interface HerdrCoreAdapterOpts {
  rpc?: HerdrCoreRpcTransport;
  daemonInstance?: string;
  machine?: string | null;
  defaultSize?: { cols: number; rows: number };
  /** Fired whenever respawnPane/handover replaces a seat's underlying herdr-core terminal address. */
  onTerminalRebound?: (seatName: string, oldAddress: string, newAddress: string) => void;
  /** Fired on live OSC 7501 status events pushed by herdr-core. */
  onAgentStatusEvent?: (seatName: string, address: string, status: SeatAgentStatus | null) => void;
}

/**
 * Seat terminal backend powered natively by `herdr-core` (`hc`).
 *
 * Managed seats run directly as herdr-core terminals labelled with `openrig.daemon`,
 * `openrig.role=seat`, and `openrig.seat=<canonicalName>` (never `herdr.space`/`herdr.tab`,
 * so closing a herdr-app view or switching layouts never terminates a daemon-owned seat).
 */
export class HerdrCoreAdapter extends TmuxAdapter implements SeatTerminalBackend {
  override readonly backendKind: TerminalBackendKind = "herdr-core";
  readonly rpc: HerdrCoreRpcTransport;
  readonly daemonInstance: string;
  private readonly defaultMachine: string | null;
  private readonly defaultSize: { cols: number; rows: number };
  private onTerminalRebound?: HerdrCoreAdapterOpts["onTerminalRebound"];
  private readonly onAgentStatusEvent?: HerdrCoreAdapterOpts["onAgentStatusEvent"];

  /** Seat name → current live herdr-core address (`t7` or `<machine>/t7`). */
  private readonly seatToAddress = new Map<string, string>();
  /** Address → latest observed terminal record (kept fresh by RPCs and events.subscribe). */
  private readonly terminalCache = new Map<string, HerdrCoreTerminal>();
  /** Per-seat environment map mirrored for `getSessionEnv` / `setSessionEnv` / respawn continuity. */
  private readonly seatEnv = new Map<string, Map<string, string>>();
  /** Tracks recent `sendText` calls (which `hc` submits with Enter) so an immediate legacy `sendKeys(["Enter"])` doesn't double-submit. */
  private readonly recentAutoSubmitted = new Map<string, number>();
  private eventStreamClose: (() => void) | null = null;

  constructor(opts: HerdrCoreAdapterOpts = {}) {
    // Superclass exec is never invoked for overridden methods; provide a clear guard if anything unimplemented calls it.
    super(async (cmd) => {
      throw new Error(`HerdrCoreAdapter does not invoke raw tmux shell command: ${cmd}`);
    });
    this.rpc = opts.rpc ?? new HerdrCoreRpcClient();
    this.daemonInstance = opts.daemonInstance ?? "default";
    this.defaultMachine = opts.machine ?? null;
    this.defaultSize = opts.defaultSize ?? { cols: 200, rows: 120 };
    this.onTerminalRebound = opts.onTerminalRebound;
    this.onAgentStatusEvent = opts.onAgentStatusEvent;
  }

  /** Open persistent `events.subscribe` stream scoped to this OpenRig daemon's terminals. */
  async startEventSubscription(): Promise<void> {
    if (this.eventStreamClose) return;
    try {
      const sub = await this.rpc.subscribe(
        { labels: { "openrig.daemon": this.daemonInstance } },
        (event) => {
          const term = event.terminal;
          if (term && typeof term === "object" && "address" in term) {
            this.indexTerminal(term as HerdrCoreTerminal);
            const seat = term.labels?.["openrig.seat"];
            if (seat && this.onAgentStatusEvent) {
              this.onAgentStatusEvent(seat, term.address, this.toSeatAgentStatus(term));
            }
          }
        },
        () => {
          this.eventStreamClose = null;
        },
      );
      this.eventStreamClose = sub.close;
      for (const term of sub.initial.terminals ?? []) {
        this.indexTerminal(term);
      }
    } catch {
      // Best-effort: RPC calls continue working even when event subscription hasn't connected yet.
    }
  }

  async close(): Promise<void> {
    this.eventStreamClose?.();
    this.eventStreamClose = null;
  }

  /** Register or replace the rebind callback invoked when a seat's herdr-core terminal address changes (e.g. handover). */
  setRebindListener(fn: HerdrCoreAdapterOpts["onTerminalRebound"]): void {
    this.onTerminalRebound = fn;
  }

  /** Resolve a seat's live herdr-core terminal address, or null if not found. */
  async getSeatAddress(target: string): Promise<string | null> {
    return this.resolveTerminalAddress(target);
  }

  private indexTerminal(term: HerdrCoreTerminal): void {
    if (term.state === "live") {
      this.terminalCache.set(term.address, term);
      const seat = term.labels?.["openrig.seat"];
      if (seat && term.labels?.["openrig.role"] === "seat") {
        this.seatToAddress.set(seat, term.address);
      }
    } else {
      this.terminalCache.delete(term.address);
      const seat = term.labels?.["openrig.seat"];
      if (seat && this.seatToAddress.get(seat) === term.address) {
        this.seatToAddress.delete(seat);
      }
    }
  }

  private toSeatAgentStatus(term: HerdrCoreTerminal): SeatAgentStatus | null {
    if (!term.status) return null;
    return {
      state: term.status.state,
      ...(term.status.app ? { app: term.status.app } : {}),
      ...(term.status.kind !== undefined ? { kind: term.status.kind } : {}),
      ...(term.status.msg ? { msg: term.status.msg } : {}),
      ...(term.status.title ? { title: term.status.title } : {}),
      turn: term.turn,
      statusMs: term.status_ms,
    };
  }

  private async refreshManagedTerminals(): Promise<HerdrCoreTerminal[]> {
    const res = await this.rpc.call<HerdrCoreListResult>("terminal.list", {
      labels: { "openrig.daemon": this.daemonInstance, "openrig.role": "seat" },
    });
    const list = res?.terminals ?? [];
    const seenAddresses = new Set<string>();
    for (const term of list) {
      seenAddresses.add(term.address);
      this.indexTerminal(term);
    }
    for (const [addr, cached] of this.terminalCache.entries()) {
      if (!seenAddresses.has(addr)) {
        this.terminalCache.delete(addr);
        const seat = cached.labels?.["openrig.seat"];
        if (seat && this.seatToAddress.get(seat) === addr) this.seatToAddress.delete(seat);
      }
    }
    return list;
  }

  async resolveTerminalAddress(target: string): Promise<string | null> {
    const key = cleanTarget(target);
    if (!key) return null;
    if (isHerdrCoreAddress(key)) return key;
    const cached = this.seatToAddress.get(key);
    if (cached) return cached;
    try {
      const list = await this.refreshManagedTerminals();
      const found = list.find((t) => t.state === "live" && t.labels?.["openrig.seat"] === key);
      return found?.address ?? null;
    } catch {
      return null;
    }
  }

  private seatNameForAddress(address: string): string | undefined {
    const cached = this.terminalCache.get(address)?.labels?.["openrig.seat"];
    if (cached) return cached;
    for (const [seat, addr] of this.seatToAddress.entries()) {
      if (addr === address) return seat;
    }
    return undefined;
  }

  override async startServer(): Promise<TmuxResult> {
    try {
      if (this.rpc instanceof HerdrCoreRpcClient) {
        await this.rpc.ensureServerRunning();
      } else {
        await this.rpc.call("server.status", {});
      }
      await this.startEventSubscription();
      return { ok: true };
    } catch (err) {
      return { ok: false, code: "herdr_core_unavailable", message: (err as Error).message };
    }
  }

  override async listSessions(): Promise<TmuxSession[]> {
    try {
      const terminals = await this.refreshManagedTerminals();
      return terminals
        .filter((t) => t.state === "live" && t.labels?.["openrig.seat"])
        .map((t) => ({
          name: t.labels["openrig.seat"]!,
          windows: 1,
          created: String(Math.floor(t.created_ms / 1000)),
          attached: false,
        }));
    } catch {
      return [];
    }
  }

  override async listWindows(sessionName: string): Promise<TmuxWindow[]> {
    const addr = await this.resolveTerminalAddress(sessionName);
    if (!addr) return [];
    return [{ index: 0, name: cleanTarget(sessionName), panes: 1, active: true }];
  }

  override async listPanes(target: string): Promise<TmuxPane[]> {
    const addr = await this.resolveTerminalAddress(target);
    if (!addr) return [];
    try {
      const term = await this.rpc.call<HerdrCoreTerminal>("terminal.get", { terminal: addr });
      this.indexTerminal(term);
      if (term.state !== "live") return [];
      return [{
        id: term.address,
        index: 0,
        cwd: term.foreground?.cwd ?? term.cwd,
        width: term.cols,
        height: term.rows,
        active: true,
      }];
    } catch {
      return [];
    }
  }

  override async probeSession(name: string): Promise<SessionProbe> {
    const seat = cleanTarget(name);
    try {
      const list = await this.refreshManagedTerminals();
      const found = list.find((t) => t.state === "live" && (t.labels?.["openrig.seat"] === seat || t.address === seat));
      return found ? { state: "present" } : { state: "absent" };
    } catch (err) {
      if (err instanceof HerdrCoreRpcError && err.kind === "not_found") {
        return { state: "absent" };
      }
      return { state: "transport_unavailable", cause: (err as Error).message };
    }
  }

  override async hasSession(name: string): Promise<boolean> {
    const probe = await this.probeSession(name);
    return probe.state === "present";
  }

  override async createSession(
    name: string,
    cwd?: string,
    env?: Record<string, string>,
    _launchOpts?: { processLimitsMode?: ProcessLimitsMode },
  ): Promise<TmuxResult> {
    const seat = cleanTarget(name);
    const mergedEnv: Record<string, string> = {
      OPENRIG_SESSION_NAME: seat,
      ...(env ?? {}),
    };
    const labels: Record<string, string> = {
      "openrig.daemon": this.daemonInstance,
      "openrig.role": "seat",
      "openrig.seat": seat,
      "openrig.opt.rigged_session_name": seat,
      ...(mergedEnv["OPENRIG_NODE_ID"] ? { "openrig.node_id": mergedEnv["OPENRIG_NODE_ID"], "openrig.opt.rigged_node_id": mergedEnv["OPENRIG_NODE_ID"] } : {}),
      ...(mergedEnv["OPENRIG_RIG_ID"] ? { "openrig.rig": mergedEnv["OPENRIG_RIG_ID"] } : {}),
      ...(mergedEnv["OPENRIG_RUNTIME"] ? { "openrig.runtime": mergedEnv["OPENRIG_RUNTIME"] } : {}),
      ...(mergedEnv["OPENRIG_OCCUPANT_GENERATION"] ? { "openrig.generation": mergedEnv["OPENRIG_OCCUPANT_GENERATION"] } : {}),
    };

    try {
      const created = await this.rpc.call<HerdrCoreTerminal>("terminal.run", {
        ...(cwd ? { cwd } : {}),
        env: mergedEnv,
        labels,
        keep: true,
        no_parent: true,
        outlive_parent: true,
        no_notify: true,
        size: this.defaultSize,
        ...(this.defaultMachine ? { on: this.defaultMachine } : {}),
      });
      this.indexTerminal(created);
      this.seatEnv.set(seat, new Map(Object.entries(mergedEnv)));
      // As the tmux adapter does: a terminal created under the seat's lifecycle lease is that operation's own, so a
      // runtime switch can later prove the staging terminal it exchanges is the one it made.
      const nodeId = mergedEnv["OPENRIG_NODE_ID"];
      if (this.deliveryGuard && nodeId && this.deliveryGuard.ownsLifecycle(nodeId)) {
        try {
          this.deliveryGuard.noteFreshLifecyclePane(nodeId, created.address);
          this.freshManaged.set(seat, { nodeId, pane: created.address });
        } catch { /* no fresh-terminal proof: a later exchange is refused */ }
      }
      return { ok: true };
    } catch (err) {
      const code = err instanceof HerdrCoreRpcError ? err.kind : "create_session_failed";
      return { ok: false, code, message: (err as Error).message };
    }
  }

  override async sendShellCommand(
    target: string,
    command: string,
    beforeInput?: () => void,
    options: TmuxShellCommandOptions = {},
  ): Promise<TmuxResult> {
    const addr = await this.resolveTerminalAddress(target);
    if (!addr) {
      return { ok: false, code: "session_not_found", message: `No live herdr-core terminal for ${target}` };
    }
    try {
      options.onInvocation?.(command);
      beforeInput?.();
      await this.rpc.call<HerdrCoreSendResult>("terminal.send", {
        terminal: addr,
        text: command,
        force: true,
      });
      return { ok: true };
    } catch (err) {
      const code = err instanceof HerdrCoreRpcError ? err.kind : "send_failed";
      return { ok: false, code, message: (err as Error).message };
    }
  }

  override async sendText(
    target: string,
    text: string,
    beforeInput?: () => void,
    options?: {
      bracketed?: boolean;
      bracketedPaste?: boolean;
      force?: boolean;
      noAutomaticResubmit?: boolean;
      beforePaste?: (pane: string) => Promise<void>;
    },
  ): Promise<TmuxResult> {
    const addr = await this.resolveTerminalAddress(target);
    if (!addr) {
      return { ok: false, code: "session_not_found", message: `No live herdr-core terminal for ${target}` };
    }
    try {
      if (options?.beforePaste) await options.beforePaste(addr);
      beforeInput?.();
      // Unbracketed single-key prompt interaction (e.g. Claude Code / Antigravity permission menus "1"/"2"/"3" or "y"/"n"):
      // use `terminal.keys` so the raw keypress reaches the prompt even when the terminal reports OSC 7501 `blocked`,
      // without bracketed paste or a stray Enter after an already-consumed menu selection.
      if (options?.bracketed === false && /^[A-Za-z0-9]$/.test(text)) {
        await this.rpc.call("terminal.keys", { terminal: addr, keys: [text] });
        return { ok: true };
      }
      await this.rpc.call<HerdrCoreSendResult>("terminal.send", {
        terminal: addr,
        text,
        ...(options?.force || options?.bracketed === false ? { force: true } : {}),
      });
      // `terminal.send` submits Enter atomically; suppress an immediate legacy follow-up `sendKeys(["Enter"])`.
      this.recentAutoSubmitted.set(addr, Date.now());
      return { ok: true };
    } catch (err) {
      const code = err instanceof HerdrCoreRpcError ? err.kind : "send_failed";
      return { ok: false, code, message: (err as Error).message };
    }
  }

  override async sendKeys(
    target: string,
    keys: string[],
    beforeInput?: () => void,
    options?: { beforeKeys?: (pane: string) => Promise<void> },
  ): Promise<TmuxResult> {
    const addr = await this.resolveTerminalAddress(target);
    if (!addr) {
      return { ok: false, code: "session_not_found", message: `No live herdr-core terminal for ${target}` };
    }

    // Avoid double-Enter when a caller follows `sendText()` immediately with `sendKeys(["Enter"])`.
    if (keys.length === 1 && (keys[0] === "Enter" || keys[0] === "enter")) {
      const sentAt = this.recentAutoSubmitted.get(addr);
      if (sentAt !== undefined && Date.now() - sentAt < 2_500) {
        this.recentAutoSubmitted.delete(addr);
        return { ok: true };
      }
    }

    try {
      if (options?.beforeKeys) await options.beforeKeys(addr);
      beforeInput?.();
      const mapped = keys.map(translateTmuxKeyToHc);
      await this.rpc.call("terminal.keys", { terminal: addr, keys: mapped });
      return { ok: true };
    } catch (err) {
      const code = err instanceof HerdrCoreRpcError ? err.kind : "send_keys_failed";
      return { ok: false, code, message: (err as Error).message };
    }
  }

  async interrupt(target: string): Promise<TmuxResult> {
    const addr = await this.resolveTerminalAddress(target);
    if (!addr) {
      return { ok: false, code: "session_not_found", message: `No live herdr-core terminal for ${target}` };
    }
    try {
      await this.rpc.call("terminal.interrupt", { terminal: addr });
      return { ok: true };
    } catch (err) {
      const code = err instanceof HerdrCoreRpcError ? err.kind : "interrupt_failed";
      return { ok: false, code, message: (err as Error).message };
    }
  }

  override async capturePaneContent(
    paneId: string,
    lines: number = 20,
    _opts?: { escapeSequences?: boolean; joinWrappedLines?: boolean },
  ): Promise<string | null> {
    const addr = await this.resolveTerminalAddress(paneId);
    if (!addr) return null;
    try {
      const res = await this.rpc.call<HerdrCoreReadResult>("terminal.read", {
        terminal: addr,
        lines: Math.max(0, Math.floor(lines)),
      });
      return res?.text ?? null;
    } catch {
      return null;
    }
  }

  override async capturePaneScreen(
    paneId: string,
    _opts?: { escapeSequences?: boolean; joinWrappedLines?: boolean },
  ): Promise<string | null> {
    return this.capturePaneContent(paneId, 0);
  }

  override async capturePaneHistory(paneTarget: string): Promise<string | null> {
    return this.capturePaneContent(paneTarget, 2000);
  }

  override async capturePanesContent(
    targets: string[],
    lines: number = 20,
    now: () => Date = () => new Date(),
  ): Promise<Map<string, PaneCapture> | null> {
    const out = new Map<string, PaneCapture>();
    await Promise.all(
      targets.map(async (target) => {
        const addr = await this.resolveTerminalAddress(target);
        if (!addr) {
          out.set(target, { text: null, capturedAt: now() });
          return;
        }
        const text = await this.capturePaneContent(addr, lines);
        const cached = this.terminalCache.get(addr);
        out.set(target, {
          text,
          capturedAt: now(),
          pane: { id: addr, pid: cached?.foreground?.pid ?? cached?.pid ?? 0 },
        });
      }),
    );
    return out;
  }

  override async getPanePid(paneId: string): Promise<number | null> {
    const addr = await this.resolveTerminalAddress(paneId);
    if (!addr) return null;
    try {
      const term = await this.rpc.call<HerdrCoreTerminal>("terminal.get", { terminal: addr });
      this.indexTerminal(term);
      return term.foreground?.pid ?? term.pid ?? null;
    } catch {
      return null;
    }
  }

  override async getPaneCommand(paneId: string): Promise<string | null> {
    const addr = await this.resolveTerminalAddress(paneId);
    if (!addr) return null;
    try {
      const term = await this.rpc.call<HerdrCoreTerminal>("terminal.get", { terminal: addr });
      this.indexTerminal(term);
      return foregroundCommand(term);
    } catch {
      return null;
    }
  }

  override async isPaneDead(paneId: string): Promise<boolean> {
    const addr = await this.resolveTerminalAddress(paneId);
    if (!addr) return true;
    try {
      const term = await this.rpc.call<HerdrCoreTerminal>("terminal.get", { terminal: addr });
      this.indexTerminal(term);
      return term.state !== "live";
    } catch {
      return true;
    }
  }

  async getAgentStatus(target: string): Promise<SeatAgentStatus | null> {
    const addr = await this.resolveTerminalAddress(target);
    if (!addr) return null;
    try {
      const term = await this.rpc.call<HerdrCoreTerminal>("terminal.get", { terminal: addr });
      this.indexTerminal(term);
      return this.toSeatAgentStatus(term);
    } catch {
      return null;
    }
  }

  override async getDefaultShell(): Promise<string | null> {
    return process.env["SHELL"] || (process.platform === "win32" ? "powershell.exe" : "/bin/sh");
  }

  override async killSession(
    name: string,
    beforeEffect?: () => void | Promise<void>,
  ): Promise<TmuxResult> {
    const seat = cleanTarget(name);
    const addr = await this.resolveTerminalAddress(seat);
    if (!addr) return { ok: true };
    try {
      if (beforeEffect) await beforeEffect();
      await this.rpc.call("terminal.kill", { terminal: addr });
      await this.rpc.call("terminal.rm", { terminal: addr }).catch(() => {});
      this.terminalCache.delete(addr);
      if (this.seatToAddress.get(seat) === addr) this.seatToAddress.delete(seat);
      this.seatEnv.delete(seat);
      this.recentAutoSubmitted.delete(addr);
      return { ok: true };
    } catch (err) {
      if (err instanceof HerdrCoreRpcError && err.kind === "not_found") {
        this.terminalCache.delete(addr);
        if (this.seatToAddress.get(seat) === addr) this.seatToAddress.delete(seat);
        return { ok: true };
      }
      return { ok: false, code: "kill_failed", message: (err as Error).message };
    }
  }

  /**
   * Handover / in-place restart replacement on herdr-core:
   * Spawns a successor herdr-core terminal carrying the seat's labels and updated cwd/env,
   * notifies observers (`onTerminalRebound`) so herdr-app rebinds its layout block directly,
   * and cleanly retires the predecessor terminal.
   */
  override async respawnPane(
    paneTarget: string,
    command?: string,
    opts?: {
      cwd?: string;
      env?: Record<string, string>;
      processLimitsMode?: ProcessLimitsMode;
      keepLimitOf?: string;
      groupSeatOf?: string;
      launchEnv?: Record<string, string>;
      seatEnvironment?: SeatEnvironmentReconciliation;
    },
  ): Promise<TmuxResult> {
    const oldAddr = await this.resolveTerminalAddress(paneTarget);
    const seat = (oldAddr ? this.seatNameForAddress(oldAddr) : undefined) ?? cleanTarget(paneTarget);
    const prevTerm = oldAddr ? this.terminalCache.get(oldAddr) : undefined;

    const mergedEnv: Record<string, string> = Object.fromEntries(this.seatEnv.get(seat) ?? []);
    if (opts?.seatEnvironment) {
      for (const rmKey of opts.seatEnvironment.remove) delete mergedEnv[rmKey];
      Object.assign(mergedEnv, opts.seatEnvironment.set);
    }
    if (opts?.env) Object.assign(mergedEnv, opts.env);
    if (opts?.launchEnv) Object.assign(mergedEnv, opts.launchEnv);
    mergedEnv["OPENRIG_SESSION_NAME"] = seat;

    const nextLabels: Record<string, string> = {
      ...(prevTerm?.labels ?? {}),
      "openrig.daemon": this.daemonInstance,
      "openrig.role": "seat",
      "openrig.seat": seat,
      ...(mergedEnv["OPENRIG_OCCUPANT_GENERATION"] ? { "openrig.generation": mergedEnv["OPENRIG_OCCUPANT_GENERATION"] } : {}),
    };

    try {
      const successor = await this.rpc.call<HerdrCoreTerminal>("terminal.run", {
        ...(command ? { line: command } : {}),
        ...(opts?.cwd ?? prevTerm?.cwd ? { cwd: opts?.cwd ?? prevTerm?.cwd } : {}),
        env: mergedEnv,
        labels: nextLabels,
        keep: true,
        no_parent: true,
        outlive_parent: true,
        no_notify: true,
        size: this.defaultSize,
        ...(this.defaultMachine ? { on: this.defaultMachine } : {}),
      });
      this.indexTerminal(successor);
      this.seatEnv.set(seat, new Map(Object.entries(mergedEnv)));

      if (oldAddr && oldAddr !== successor.address) {
        this.onTerminalRebound?.(seat, oldAddr, successor.address);
        await this.rpc.call("terminal.kill", { terminal: oldAddr }).catch(() => {});
        await this.rpc.call("terminal.rm", { terminal: oldAddr }).catch(() => {});
        this.terminalCache.delete(oldAddr);
      }

      return { ok: true };
    } catch (err) {
      const code = err instanceof HerdrCoreRpcError ? err.kind : "respawn_failed";
      return { ok: false, code, message: (err as Error).message };
    }
  }

  override async setSessionOption(sessionName: string, key: string, value: string): Promise<TmuxResult> {
    const addr = await this.resolveTerminalAddress(sessionName);
    if (!addr) return { ok: false, code: "session_not_found", message: `No live herdr-core terminal for ${sessionName}` };
    const labelKey = optionLabelKey(key);
    try {
      await this.rpc.call("terminal.label", { terminal: addr, labels: { [labelKey]: value } });
      const cached = this.terminalCache.get(addr);
      if (cached) cached.labels[labelKey] = value;
      return { ok: true };
    } catch (err) {
      return { ok: false, code: "label_failed", message: (err as Error).message };
    }
  }

  override async getSessionOption(sessionName: string, key: string): Promise<string | null> {
    const addr = await this.resolveTerminalAddress(sessionName);
    if (!addr) return null;
    const labelKey = optionLabelKey(key);
    try {
      const term = await this.rpc.call<HerdrCoreTerminal>("terminal.get", { terminal: addr });
      this.indexTerminal(term);
      return term.labels?.[labelKey] ?? null;
    } catch {
      return null;
    }
  }

  override async setServerOption(_option: string, _value: string): Promise<TmuxResult> {
    // herdr-core manages clipboard/mouse/scrollback natively; tmux server options are no-ops.
    return { ok: true };
  }

  override async showServerOption(_option: string): Promise<string | null> {
    return null;
  }

  override async setSessionEnv(session: string, key: string, value: string): Promise<void> {
    const seat = cleanTarget(session);
    let map = this.seatEnv.get(seat);
    if (!map) {
      map = new Map();
      this.seatEnv.set(seat, map);
    }
    map.set(key, value);
    if (key === "OPENRIG_NODE_ID" || key === "OPENRIG_OCCUPANT_GENERATION" || key === "OPENRIG_RUNTIME") {
      const addr = await this.resolveTerminalAddress(seat);
      if (addr) {
        const labelKey = key === "OPENRIG_NODE_ID"
          ? "openrig.node_id"
          : key === "OPENRIG_RUNTIME"
            ? "openrig.runtime"
            : "openrig.generation";
        await this.rpc.call("terminal.label", { terminal: addr, labels: { [labelKey]: value } }).catch(() => {});
      }
    }
  }

  override async getSessionEnv(session: string, key: string): Promise<string | undefined> {
    const seat = cleanTarget(session);
    const local = this.seatEnv.get(seat)?.get(key);
    if (local !== undefined) return local;
    if (key === "OPENRIG_SESSION_NAME") return seat;
    return undefined;
  }

  override async unsetSessionEnv(session: string, key: string): Promise<void> {
    this.seatEnv.get(cleanTarget(session))?.delete(key);
  }

  override async readAllSessionWindows(): Promise<Map<string, { activity: number; size: string }> | null> {
    try {
      const list = await this.refreshManagedTerminals();
      const out = new Map<string, { activity: number; size: string }>();
      for (const term of list) {
        const seat = term.labels?.["openrig.seat"];
        if (!seat || term.state !== "live") continue;
        const activitySec = Math.floor((term.status_ms ?? term.created_ms) / 1000);
        out.set(seat, {
          activity: activitySec,
          size: `${term.cols}x${term.rows}:${term.address}:${term.pid ?? 0}:turn=${term.turn}`,
        });
      }
      return out;
    } catch {
      return null;
    }
  }

  override async readAllSessionWindowActivity(): Promise<Map<string, number> | null> {
    const windows = await this.readAllSessionWindows();
    if (!windows) return null;
    const out = new Map<string, number>();
    for (const [seat, info] of windows.entries()) out.set(seat, info.activity);
    return out;
  }

  override async readAllPaneProcesses(): Promise<Map<string, { pid: number | null; command: string | null; dead?: boolean }> | null> {
    try {
      const list = await this.refreshManagedTerminals();
      const out = new Map<string, { pid: number | null; command: string | null; dead?: boolean }>();
      for (const term of list) {
        out.set(term.address, {
          pid: term.foreground?.pid ?? term.pid ?? null,
          command: foregroundCommand(term),
          dead: term.state !== "live",
        });
      }
      return out;
    } catch {
      return null;
    }
  }

  override async listClients(): Promise<TmuxClient[]> {
    return [];
  }

  override async isPaneInMode(_paneId: string): Promise<boolean | null> {
    return false;
  }

  override async cancelPaneMode(_target: string): Promise<TmuxResult> {
    return { ok: true };
  }

  /** A seat is one herdr-core terminal: one window when it's live. */
  override async listSessionWindows(name: string): Promise<TmuxWindow[]> {
    return this.listWindows(name);
  }

  /** The live, daemon-owned terminal a seat or staging name labels now, read fresh from herdr-core (null: none). */
  private async liveTerminalNamed(name: string): Promise<HerdrCoreTerminal | null> {
    const list = await this.refreshManagedTerminals();
    return list.find((t) => t.state === "live" && t.labels?.["openrig.seat"] === name) ?? null;
  }

  /** The labels that name a seat's session rather than its process: what a tmux session keeps when panes swap. */
  private static sessionLabels(term: HerdrCoreTerminal): Record<string, string> {
    return Object.fromEntries(Object.entries(term.labels ?? {})
      .filter(([key]) => key.startsWith("openrig.") && key !== "openrig.daemon" && key !== "openrig.role"));
  }

  /** `to`'s session labels, plus a removal (`key=""`) for each of `from`'s that `to` lacks. */
  private static relabel(from: Record<string, string>, to: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = { ...to };
    for (const key of Object.keys(from)) if (!(key in to)) out[key] = "";
    return out;
  }

  private async setLabels(address: string, labels: Record<string, string>): Promise<void> {
    const res = await this.rpc.call<HerdrCoreTerminal>("terminal.label", { terminal: address, labels });
    const cached = this.terminalCache.get(address);
    if (res && typeof res === "object" && "address" in res && res.labels) this.terminalCache.set(address, res);
    else if (cached) {
      for (const [key, value] of Object.entries(labels)) {
        if (value === "") delete cached.labels[key];
        else cached.labels[key] = value;
      }
    }
  }

  /**
   * Runtime switch on herdr-core: a seat is the terminal its labels name, so the exchange swaps the two terminals'
   * session labels (seat name, generation, runtime, options). The seat's name then labels the staged successor and the
   * staging name labels the predecessor, as tmux's swap-pane leaves them. herdr-core has no conditional relabel, so both
   * terminals are read just before and the first relabel is undone if the second fails. The same call with the panes
   * reversed undoes an exchange. Needs the seat's lifecycle lease and the staging terminal this lease created.
   */
  override async swapRuntimeSwitchPanes(input: { nodeId: string; stagingSession: string; canonicalSession: string; canonicalPane: string; stagedPane: string;
    allowOtherCanonicalPanes?: true; restoreClaudeFork?: true }): Promise<TmuxResult> {
    try {
      const created = this.freshManaged.get(input.stagingSession);
      if (this.deliveryGuard?.maybeTarget(input.stagingSession)) throw new Error("The staging session is now another seat's; nothing was exchanged.");
      if (this.deliveryGuard && (!this.deliveryGuard.ownsLifecycle(input.nodeId) || created?.nodeId !== input.nodeId || created.pane !== input.stagedPane)) {
        throw new Error("A runtime switch exchange requires the seat's lifecycle lease and its own staging terminal.");
      }
      const seat = await this.liveTerminalNamed(input.canonicalSession);
      const staged = await this.liveTerminalNamed(input.stagingSession);
      const nodeOf = (term: HerdrCoreTerminal) => term.labels?.["openrig.node_id"];
      if (!seat || !staged || seat.address !== input.canonicalPane || staged.address !== input.stagedPane
        || (nodeOf(seat) && nodeOf(seat) !== input.nodeId) || (nodeOf(staged) && nodeOf(staged) !== input.nodeId)) {
        throw new Error("The seat's or the staging session's terminal changed; nothing was exchanged.");
      }
      const seatLabels = HerdrCoreAdapter.sessionLabels(seat);
      const stagedLabels = HerdrCoreAdapter.sessionLabels(staged);
      this.deliveryGuard?.checkInput(input.nodeId);
      // The seat's terminal gives up its name first: for a moment no terminal holds the seat, never two.
      await this.setLabels(seat.address, HerdrCoreAdapter.relabel(seatLabels, stagedLabels));
      /** Which name a terminal carries now, read fresh (null: unreadable). A relabel that timed out may still have landed. */
      const nameOf = async (address: string): Promise<string | null | undefined> => {
        try {
          const term = await this.rpc.call<HerdrCoreTerminal>("terminal.get", { terminal: address });
          if (term?.state !== "live") return undefined;
          this.terminalCache.set(address, term);
          return term.labels?.["openrig.seat"];
        } catch { return null; }
      };
      try {
        await this.setLabels(staged.address, HerdrCoreAdapter.relabel(stagedLabels, seatLabels));
      } catch (error) {
        // Undo only when the staged terminal positively doesn't carry the seat's name: if the failed request landed
        // anyway, the exchange happened, and undoing it would leave two terminals holding the seat.
        const stagedName = await nameOf(staged.address);
        if (stagedName === null) {
          throw new Error(`The exchange stopped halfway (${(error as Error).message}) and the staged terminal ${staged.address} couldn't be read `
            + `to tell whether it took the seat's name; nothing more was changed. Terminal ${seat.address} is labelled ${input.stagingSession}.`);
        }
        if (stagedName !== input.canonicalSession) {
          try { await this.setLabels(seat.address, HerdrCoreAdapter.relabel(stagedLabels, seatLabels)); }
          catch (undo) {
            if (await nameOf(seat.address) !== input.canonicalSession) {
              throw new Error(`The exchange stopped halfway (${(error as Error).message}) and couldn't be undone (${(undo as Error).message}): `
                + `terminal ${seat.address} is labelled ${input.stagingSession} and no terminal holds ${input.canonicalSession}.`);
            }
          }
          throw new Error(`The staged terminal couldn't be relabelled (${(error as Error).message}); nothing was exchanged.`);
        }
        // The relabel landed despite the error: carry on as an exchange.
      }
      this.seatToAddress.set(input.canonicalSession, staged.address);
      this.seatToAddress.set(input.stagingSession, seat.address);
      // The staging session now holds the other terminal; its retirement (or a rollback) addresses that one.
      this.freshManaged.set(input.stagingSession, { nodeId: input.nodeId, pane: input.canonicalPane });
      this.onTerminalRebound?.(input.canonicalSession, seat.address, staged.address);
      return { ok: true };
    } catch (error) {
      return { ok: false, code: "runtime_switch_target_changed", message: (error as Error).message };
    }
  }

  /** Recovery only: take back custody of a staging terminal a durable runtime-switch record names, after a restart. Its
   *  address, the seat it was made for and its generation (all labels, so they survive a daemon restart) must match. */
  override async adoptRuntimeSwitchStaging(input: { nodeId: string; stagingSession: string; pane: string; generations: string[] }): Promise<TmuxResult> {
    try {
      if (this.deliveryGuard && !this.deliveryGuard.ownsLifecycle(input.nodeId)) throw new Error("Runtime switch recovery requires the seat's lifecycle lease.");
      if (this.deliveryGuard?.maybeTarget(input.stagingSession)) throw new Error("The staging session is now another seat's; nothing was touched.");
      const staged = await this.liveTerminalNamed(input.stagingSession);
      const generation = staged?.labels?.["openrig.generation"];
      if (!staged || staged.address !== input.pane || staged.labels?.["openrig.node_id"] !== input.nodeId
        || !generation || !input.generations.includes(generation)) {
        throw new Error("The staging session's identity changed; nothing was touched.");
      }
      this.freshManaged.set(input.stagingSession, { nodeId: input.nodeId, pane: input.pane });
      return { ok: true };
    } catch (error) {
      return { ok: false, code: "runtime_switch_target_changed", message: (error as Error).message };
    }
  }

  /** After a committed runtime switch: the seat's terminal is labelled with the successor's runtime and generation, and
   *  its mirrored environment carries them for a later respawn. */
  override async setRuntimeSwitchEnvironment(session: string, runtime: string, generation: string): Promise<TmuxResult> {
    const seat = cleanTarget(session);
    const addr = await this.resolveTerminalAddress(seat);
    if (!addr) return { ok: false, code: "session_not_found", message: `No live herdr-core terminal for ${session}` };
    try {
      await this.setLabels(addr, { "openrig.runtime": runtime, "openrig.generation": generation });
      let map = this.seatEnv.get(seat);
      if (!map) { map = new Map(); this.seatEnv.set(seat, map); }
      map.set("OPENRIG_RUNTIME", runtime);
      map.set("OPENRIG_OCCUPANT_GENERATION", generation);
      return { ok: true };
    } catch (err) {
      return { ok: false, code: "label_failed", message: (err as Error).message };
    }
  }

  /** Build the native `hc attach` command for CLI/recovery surfaces. */
  attachCommandFor(address: string, opts: { readOnly?: boolean } = {}): string[] {
    return ["hc", "attach", ...(opts.readOnly ? ["--observe"] : []), address];
  }
}

export { os };
