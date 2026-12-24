// Formal terminal-backend seam separating OpenRig's domain services from a specific
// PTY multiplexer (`herdr-core`, `rex`, or `tmux` / `psmux`).
// HerdrCoreAdapter, RexSeatAdapter and TmuxAdapter satisfy this contract.

import type Database from "better-sqlite3";
import type {
  PaneCapture,
  SessionProbe,
  TmuxPane,
  TmuxResult,
  TmuxSession,
  TmuxShellCommandOptions,
} from "../adapters/tmux.js";

export type TerminalBackendKind = "herdr-core" | "rex" | "tmux";

/** Native OSC 7501 agent status reported by herdr-core (or null when unavailable). */
export interface SeatAgentStatus {
  state: "idle" | "working" | "done" | "blocked" | "error";
  app?: string;
  kind?: string | null;
  msg?: string;
  title?: string;
  turn: number;
  statusMs?: number | null;
}

/** What runs seats when nothing else decides. Rex doesn't run on Windows. */
export const DEFAULT_TERMINAL_BACKEND: TerminalBackendKind = process.platform === "win32" ? "herdr-core" : "rex";

type BackendChoice = { env?: NodeJS.ProcessEnv; configured?: string | null };

/** The backend someone chose, by environment variable or else by setting; null when nobody did. */
export function chosenTerminalBackend(opts: BackendChoice = {}): TerminalBackendKind | null {
  for (const raw of [(opts.env ?? process.env)["OPENRIG_TERMINAL_BACKEND"], opts.configured]) {
    const value = raw?.trim().toLowerCase();
    if (value === "tmux" || value === "rex" || value === "herdr-core") return value;
    if (value === "hc") return "herdr-core";
  }
  return null;
}

/**
 * Resolve which PTY backend owns managed seats.
 * Precedence:
 *   1. `OPENRIG_TERMINAL_BACKEND` env var (`"herdr-core"` | `"rex"` | `"tmux"`)
 *   2. Persisted user setting `terminal.backend`
 *   3. The backend this daemon's seats are on (`inUse`), so an update or a removed setting never leaves them behind
 *   4. Default: `"rex"` (unless `hasExplicitTmuxTestStub` is true)
 */
export function resolveTerminalBackendMode(opts: BackendChoice & {
  hasExplicitTmuxTestStub?: boolean;
  inUse?: TerminalBackendKind | null;
} = {}): TerminalBackendKind {
  const chosen = chosenTerminalBackend(opts);
  if (chosen) return chosen;
  if (opts.hasExplicitTmuxTestStub) return "tmux";
  return opts.inUse ?? DEFAULT_TERMINAL_BACKEND;
}

/** The backend this daemon's seats are on, which the database keeps as seats are bound to terminals (migration 220); null
 *  while there are none. */
export function terminalBackendInUse(db: Database.Database): TerminalBackendKind | null {
  const row = db.prepare("SELECT backend FROM terminal_backend_in_use WHERE EXISTS (SELECT 1 FROM sessions)").get() as { backend: TerminalBackendKind } | undefined;
  return row?.backend ?? null;
}

/** The running seats whose terminal, by its id, isn't one of `backend`'s: a daemon on `backend` can't see them. */
export function seatsRunningElsewhere(db: Database.Database, backend: TerminalBackendKind): string[] {
  const rows = db.prepare(`SELECT DISTINCT b.tmux_session AS seat, b.tmux_pane AS pane FROM bindings b
    JOIN sessions s ON s.node_id = b.node_id AND s.status = 'running'
    WHERE b.attachment_type = 'tmux' AND b.tmux_session IS NOT NULL AND b.tmux_pane IS NOT NULL ORDER BY seat`).all() as { seat: string; pane: string }[];
  const of = (pane: string): TerminalBackendKind | null => /^%\d+$/.test(pane) ? (Number(pane.slice(1)) > 1_000_000 ? "rex" : "tmux")
    : /(^|\/)t[0-9a-z]+$/.test(pane) ? "herdr-core" : null;
  return rows.filter(({ pane }) => ![null, backend].includes(of(pane))).map(({ seat }) => seat);
}

export interface SeatTerminalBackend {
  readonly backendKind: TerminalBackendKind;
  startServer(): Promise<TmuxResult>;
  listSessions(): Promise<TmuxSession[]>;
  listPanes(target: string, allWindows?: boolean, literalSessionName?: boolean, windowIndex?: number): Promise<TmuxPane[]>;
  probeSession(name: string): Promise<SessionProbe>;
  hasSession(name: string): Promise<boolean>;
  createSession(name: string, cwd?: string, env?: Record<string, string>): Promise<TmuxResult>;
  sendText(target: string, text: string, beforeInput?: () => void): Promise<TmuxResult>;
  sendShellCommand(target: string, command: string, beforeInput?: () => void, options?: TmuxShellCommandOptions): Promise<TmuxResult>;
  sendKeys(target: string, keys: string[], beforeInput?: () => void): Promise<TmuxResult>;
  killSession(name: string, beforeEffect?: () => void | Promise<void>): Promise<TmuxResult>;
  capturePaneContent(paneId: string, lines?: number, opts?: { escapeSequences?: boolean; joinWrappedLines?: boolean }): Promise<string | null>;
  capturePaneScreen(paneId: string, opts?: { escapeSequences?: boolean; joinWrappedLines?: boolean }): Promise<string | null>;
  capturePaneHistory(paneTarget: string): Promise<string | null>;
  capturePanesContent(targets: string[], lines?: number): Promise<Map<string, PaneCapture> | null>;
  getPanePid(paneId: string): Promise<number | null>;
  getPaneCommand(paneId: string): Promise<string | null>;
  isPaneDead(paneId: string): Promise<boolean>;
  setSessionOption(sessionName: string, key: string, value: string): Promise<TmuxResult>;
  getSessionOption(sessionName: string, key: string): Promise<string | null>;
  getSessionEnv(session: string, key: string): Promise<string | undefined>;
  setSessionEnv(session: string, key: string, value: string): Promise<void>;
  readAllPaneProcesses(): Promise<Map<string, { pid: number | null; command: string | null; dead?: boolean }> | null>;
  /** Resolve a seat name or target to its native herdr-core terminal address (`t7` / `machine/t7`), if hosted on herdr-core. */
  resolveTerminalAddress?(target: string): Promise<string | null>;
  /** Read native OSC 7501 agent status from herdr-core when supported. */
  getAgentStatus?(target: string): Promise<SeatAgentStatus | null>;
  /** Send a turn interrupt (`hc interrupt`) without killing the terminal process. */
  interrupt?(target: string): Promise<TmuxResult>;
  /** Close any persistent event/RPC connections held by the backend. */
  close?(): Promise<void>;
}
