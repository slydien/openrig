// Direct JSON-RPC 2.0 Unix socket client for herdr-core (`hc`).
// Implements the OpenRPC v0.1.23 protocol (`hc schema`) without spawning a subprocess per call,
// and supports persistent `events.subscribe` streaming for real-time terminal & OSC 7501 updates.

import { execFile } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export interface HerdrCoreStatus {
  app?: string;
  kind?: string | null;
  msg?: string;
  progress?: number | null;
  state: "idle" | "working" | "done" | "blocked" | "error";
  title?: string;
}

/** herdr-core's `Foreground` (`hc schema`): the pane's foreground process group leader. It has no `command`. */
export interface HerdrCoreForeground {
  /** Its name as the OS has it (`claude`, `agy`, `bash`), like tmux's pane_current_command. */
  name?: string | null;
  argv?: string[] | null;
  cwd?: string | null;
  pid?: number | null;
}

export interface HerdrCoreTerminal {
  address: string;
  argv: string[];
  cols: number;
  rows: number;
  created_ms: number;
  cwd: string;
  exit_code: number | null;
  finished_ms: number | null;
  foreground: HerdrCoreForeground | null;
  keep: boolean;
  labels: Record<string, string>;
  name: string | null;
  parent: string | null;
  pid: number | null;
  reason: string | null;
  reported: boolean;
  signal: number | null;
  state: "live" | "finished";
  status: HerdrCoreStatus | null;
  status_ms: number | null;
  title: string;
  turn: number;
}

export interface HerdrCoreReadResult {
  complete: boolean;
  how: "screen" | "history" | "stitched";
  text: string;
  why: string | null;
}

export interface HerdrCoreSendResult {
  started: boolean | null;
  status: string | null;
  turn: number;
}

export interface HerdrCoreListResult {
  terminals: HerdrCoreTerminal[];
}

export interface HerdrCoreSubscribeResult {
  seq: number;
  terminals: HerdrCoreTerminal[];
}

export interface HerdrCoreEvent {
  seq?: number;
  kind?: string;
  terminal?: HerdrCoreTerminal | string;
  [k: string]: unknown;
}

export class HerdrCoreRpcError extends Error {
  constructor(
    readonly kind: string,
    message: string,
    readonly hint?: string,
    readonly code?: number,
  ) {
    super(message);
    this.name = "HerdrCoreRpcError";
  }
}

export interface HerdrCoreRpcTransport {
  call<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  subscribe(
    params: Record<string, unknown>,
    onEvent: (event: HerdrCoreEvent) => void,
    onClose?: (err?: Error) => void,
  ): Promise<{ initial: HerdrCoreSubscribeResult; close: () => void }>;
  readonly socketPath: string;
  readonly session: string;
}

/** Resolve herdr-core's Unix socket path using the same precedence as `hc`. */
export function resolveHerdrCoreSocket(env: NodeJS.ProcessEnv = process.env): { socketPath: string; session: string } {
  const session = env["HC_SESSION"]?.trim() || "default";
  const explicit = env["HC_SOCKET"]?.trim();
  if (explicit) return { socketPath: explicit, session };
  const runtimeDir = env["XDG_RUNTIME_DIR"]?.trim()
    || (process.platform === "linux" && typeof process.getuid === "function"
      ? `/run/user/${process.getuid()}`
      : os.tmpdir());
  return {
    socketPath: path.join(runtimeDir, "herdr-core", `${session}.sock`),
    session,
  };
}

/**
 * JSON-RPC 2.0 client talking directly to herdr-core's Unix socket.
 * Uses one clean newline-delimited request/response per RPC call (matching herdr-core's
 * unframed line protocol) and a dedicated long-lived socket for `events.subscribe`.
 */
export class HerdrCoreRpcClient implements HerdrCoreRpcTransport {
  readonly socketPath: string;
  readonly session: string;
  private nextId = 1;
  private readonly defaultTimeoutMs: number;
  private readonly hcBin: string;

  constructor(opts: {
    socketPath?: string;
    session?: string;
    env?: NodeJS.ProcessEnv;
    defaultTimeoutMs?: number;
    hcBin?: string;
  } = {}) {
    const resolved = resolveHerdrCoreSocket(opts.env);
    this.socketPath = opts.socketPath ?? resolved.socketPath;
    this.session = opts.session ?? resolved.session;
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 15_000;
    this.hcBin = opts.hcBin ?? "hc";
  }

  /** Explicitly start/wake herdr-core via `hc server start` when its socket does not yet exist. */
  async ensureServerRunning(timeoutMs = 10_000): Promise<void> {
    try {
      await this.call("server.status", {}, 1_500);
      return;
    } catch (err) {
      if (!(err instanceof HerdrCoreRpcError) || err.kind !== "unavailable") throw err;
    }
    await new Promise<void>((resolve, reject) => {
      const env: NodeJS.ProcessEnv = { ...process.env, HC_SESSION: this.session, HC_SOCKET: this.socketPath };
      delete env["HC_TERMINAL_ID"];
      delete env["HC_TERMINAL_SOCKET"];
      delete env["HC_SCOPE"];
      execFile(this.hcBin, ["server", "start", "--json"], { env, timeout: timeoutMs, encoding: "utf8" }, (err, _stdout, stderr) => {
        if (err) {
          reject(new HerdrCoreRpcError("unavailable", (stderr || err.message || "failed to start herdr-core").trim()));
          return;
        }
        resolve();
      });
    });
  }

  call<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = this.defaultTimeoutMs): Promise<T> {
    const id = this.nextId++;
    const payload = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;

    return new Promise<T>((resolve, reject) => {
      const socket = net.createConnection({ path: this.socketPath });
      socket.setEncoding("utf8");
      let settled = false;
      let connected = false;
      let buffer = "";

      const done = (err: Error | null, value?: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (err) reject(err);
        else resolve(value as T);
      };

      const timer = setTimeout(() => {
        done(new HerdrCoreRpcError(
          connected ? "timeout" : "unavailable",
          `herdr-core RPC '${method}' timed out after ${timeoutMs} ms`,
        ));
      }, timeoutMs);

      socket.on("connect", () => {
        connected = true;
        socket.write(payload);
      });

      socket.on("data", (chunk: string) => {
        buffer += chunk;
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(line) as Record<string, unknown>;
          } catch {
            done(new HerdrCoreRpcError("protocol_error", `Unparseable herdr-core JSON-RPC line: ${line.slice(0, 120)}`));
            return;
          }
          if (msg.id !== id) continue;
          if (msg.error && typeof msg.error === "object") {
            const e = msg.error as { code?: number; message?: string; data?: { kind?: string; hint?: string } };
            done(new HerdrCoreRpcError(
              e.data?.kind ?? "rpc_error",
              e.message ?? `herdr-core error on ${method}`,
              e.data?.hint,
              e.code,
            ));
            return;
          }
          done(null, msg.result as T);
          return;
        }
      });

      socket.on("error", (err: NodeJS.ErrnoException) => {
        done(new HerdrCoreRpcError(
          connected ? "transport_error" : "unavailable",
          `herdr-core socket error (${this.socketPath}): ${err.code ?? err.message}`,
        ));
      });

      socket.on("end", () => {
        if (!settled) {
          done(new HerdrCoreRpcError(
            connected ? "eof" : "unavailable",
            `herdr-core closed connection before replying to '${method}'`,
          ));
        }
      });
    });
  }

  subscribe(
    params: Record<string, unknown>,
    onEvent: (event: HerdrCoreEvent) => void,
    onClose?: (err?: Error) => void,
  ): Promise<{ initial: HerdrCoreSubscribeResult; close: () => void }> {
    const id = this.nextId++;
    const payload = `${JSON.stringify({ jsonrpc: "2.0", id, method: "events.subscribe", params })}\n`;

    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ path: this.socketPath });
      socket.setEncoding("utf8");
      let initialized = false;
      let closed = false;
      let buffer = "";

      const close = () => {
        if (closed) return;
        closed = true;
        socket.destroy();
      };

      const initTimer = setTimeout(() => {
        if (!initialized) {
          close();
          reject(new HerdrCoreRpcError("timeout", "herdr-core events.subscribe timed out"));
        }
      }, this.defaultTimeoutMs);

      socket.on("connect", () => {
        socket.write(payload);
      });

      socket.on("data", (chunk: string) => {
        buffer += chunk;
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (!initialized && msg.id === id) {
            clearTimeout(initTimer);
            if (msg.error && typeof msg.error === "object") {
              const e = msg.error as { code?: number; message?: string; data?: { kind?: string; hint?: string } };
              close();
              reject(new HerdrCoreRpcError(e.data?.kind ?? "rpc_error", e.message ?? "events.subscribe failed", e.data?.hint, e.code));
              return;
            }
            initialized = true;
            resolve({ initial: msg.result as HerdrCoreSubscribeResult, close });
            continue;
          }
          if (initialized) {
            const event = (msg.params && typeof msg.params === "object" ? msg.params : msg) as HerdrCoreEvent;
            try { onEvent(event); } catch { /* listener error isolated */ }
          }
        }
      });

      socket.on("error", (err: NodeJS.ErrnoException) => {
        clearTimeout(initTimer);
        const rpcErr = new HerdrCoreRpcError("unavailable", `herdr-core event socket error: ${err.code ?? err.message}`);
        if (!initialized) {
          close();
          reject(rpcErr);
        } else if (!closed) {
          closed = true;
          onClose?.(rpcErr);
        }
      });

      socket.on("close", () => {
        clearTimeout(initTimer);
        if (!initialized && !closed) {
          closed = true;
          reject(new HerdrCoreRpcError("eof", "herdr-core closed event stream before subscribe ack"));
        } else if (!closed) {
          closed = true;
          onClose?.();
        }
      });
    });
  }
}
