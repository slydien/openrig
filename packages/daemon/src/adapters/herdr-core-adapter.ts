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

  /** Build the native `hc attach` command for CLI/recovery surfaces. */
  attachCommandFor(address: string, opts: { readOnly?: boolean } = {}): string[] {
    return ["hc", "attach", ...(opts.readOnly ? ["--observe"] : []), address];
  }
}

export { os };
