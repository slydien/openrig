// One long-lived connection to a Rex server's control API (WebSocket subprotocol `rex.control.v1`, `/api/control` on the
// server's Unix socket). A `rex api call` process costs about 30 ms, a request on an open connection about 0.4 ms, and
// OpenRig reads every seat about once a second. Rex documents the methods (`rex api list`) but not this framing, which is
// the one its own CLI uses, seen with Rex 1.0.1 (API revision 31).

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import WsClient from "ws";
import { resolveRexBinary } from "../domain/terminal/rex-transport.js";
import { parentSessionEnvKeys } from "../domain/parent-session-env.js";
import { withoutTmuxCredentialEnv } from "./tmux-credential-env.js";

const PROTOCOL = "rex.control.v1";
const API_REVISION = 31;
/** The server's `limits.max_message_bytes`; it drops a connection that sends more. */
const MAX_REQUEST_BYTES = 1_000_000;

/** `unavailable`: nothing was sent. `connection_lost` and `timeout`: the request may have been applied. Any other kind is
 *  Rex's own error code (`not_found`, `session_not_found`, `bad_request`, ...). */
export class RexRpcError extends Error {
  constructor(readonly kind: string, message: string) {
    super(message);
    this.name = "RexRpcError";
  }
}

export interface RexRpc {
  readonly socketPath: string;
  /** Connect if needed, and name the server's current run: the id changes each time the server starts. */
  instanceId(): Promise<string>;
  call<T = unknown>(method: string, payload?: Record<string, unknown>): Promise<T>;
  /** Start the person's Rex server when none answers on the socket. */
  ensureServerRunning(): Promise<void>;
  close(): void;
}

/** The Rex server's socket, chosen as the `rex` command chooses it: REX_SERVER, else `server.sock` in REX_RUNTIME_DIR, else
 *  in `$XDG_RUNTIME_DIR/rex`, else in `~/.local/state/rex/run`. */
export function resolveRexSocket(env: NodeJS.ProcessEnv = process.env): string {
  const server = env["REX_SERVER"]?.trim();
  if (server) {
    const file = server.startsWith("unix://") ? server.slice("unix://".length) : server;
    if (!path.isAbsolute(file)) {
      throw new RexRpcError("unavailable", `REX_SERVER names ${server}; OpenRig runs seats only in a Rex server on this machine, by its socket path`);
    }
    return file;
  }
  const own = env["REX_RUNTIME_DIR"]?.trim();
  if (own) return path.join(own, "server.sock");
  const user = typeof process.getuid === "function" ? `/run/user/${process.getuid()}` : "";
  const runtime = env["XDG_RUNTIME_DIR"]?.trim() || (user && existsSync(user) ? user : "");
  if (runtime) return path.join(runtime, "rex", "server.sock");
  return path.join(env["XDG_STATE_HOME"]?.trim() || path.join(os.homedir(), ".local", "state"), "rex", "run", "server.sock");
}

/** Set by the test suites' shared setup to the person's own Rex socket(s), joined by the path delimiter. */
export const TEST_REFUSE_DEFAULT_REX_ENV = "OPENRIG_TEST_REFUSE_DEFAULT_REX";

/** In a test process, refuse the person's own Rex server, as assertNotDefaultCoreInTests does for herdr-core. */
export function assertNotDefaultRexInTests(socketPath: string, env: NodeJS.ProcessEnv = process.env): void {
  const refused = (env[TEST_REFUSE_DEFAULT_REX_ENV] ?? "").split(path.delimiter).filter(Boolean).map((p) => path.resolve(p));
  if (!refused.includes(path.resolve(socketPath))) return;
  throw new RexRpcError("refused", `test refused to reach the person's Rex server at ${socketPath}: tests use their own (REX_SERVER)`);
}

/** The environment a Rex server is started with. Every terminal it ever runs inherits it, the person's own included, so
 *  nothing of OpenRig's, no credential and no parent terminal's identity goes in. */
export function rexServerEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...withoutTmuxCredentialEnv(env) };
  for (const key of [...parentSessionEnvKeys(clean), "TMUX", "TMUX_PANE"]) delete clean[key];
  for (const key of Object.keys(clean)) if (/^(OPENRIG|RIGGED)_/.test(key)) delete clean[key];
  return clean;
}

const REX_NEEDED = "OpenRig runs its agents in Rex: get it at https://www.superlogical.com/rex/docs, or choose another terminal backend with "
  + "`rig config set terminal.backend herdr-core` (or tmux) and restart the daemon.";

interface Pending { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
interface Connection { socket: WsClient; instanceId: string }

export class RexRpcClient implements RexRpc {
  readonly socketPath: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly pending = new Map<string, Pending>();
  private connecting: Promise<Connection> | null = null;
  private nextId = 1;

  constructor(opts: { socketPath?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}) {
    this.env = opts.env ?? process.env;
    this.socketPath = opts.socketPath ?? resolveRexSocket(this.env);
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  async instanceId(): Promise<string> { return (await this.connection()).instanceId; }

  async call<T = unknown>(method: string, payload: Record<string, unknown> = {}): Promise<T> {
    return this.request<T>((await this.connection()).socket, method, payload);
  }

  async ensureServerRunning(): Promise<void> {
    try { await this.connection(); return; }
    catch (err) { if (!(err instanceof RexRpcError) || err.kind !== "unavailable") throw err; }
    const bin = resolveRexBinary(this.env);
    if (!bin) throw new RexRpcError("unavailable", `Rex isn't installed on this machine (no \`rex\` on the daemon's PATH). ${REX_NEEDED}`);
    await new Promise<void>((resolve, reject) => {
      execFile(bin, ["-S", `unix://${this.socketPath}`, "server", "start"], { env: rexServerEnvironment(this.env), timeout: 15_000, encoding: "utf8" },
        (err, _stdout, stderr) => err ? reject(new RexRpcError("unavailable", `Rex didn't start: ${(stderr || err.message).trim()}. ${REX_NEEDED}`)) : resolve());
    });
    await this.connection();
  }

  close(): void {
    const connecting = this.connecting;
    this.connecting = null;
    void connecting?.then(({ socket }) => socket.close(), () => {});
  }

  /** The open connection, or a new one. A lost connection is replaced on the next call; no request is ever repeated. */
  private connection(): Promise<Connection> {
    if (this.connecting) return this.connecting;
    const attempt = this.connect();
    this.connecting = attempt;
    attempt.catch(() => { if (this.connecting === attempt) this.connecting = null; });
    return attempt;
  }

  private async connect(): Promise<Connection> {
    assertNotDefaultRexInTests(this.socketPath);
    const socket = await this.open();
    try {
      // Without this, a method that takes a session id is refused on this connection.
      await this.request(socket, "session.attach_all", { event_scope: "session" });
      const status = await this.request<{ instance_id?: string }>(socket, "server.status", {});
      if (!status.instance_id) throw new RexRpcError("protocol_error", "Rex's server.status named no instance");
      return { socket, instanceId: status.instance_id };
    } catch (err) {
      socket.close();
      throw err;
    }
  }

  private open(): Promise<WsClient> {
    return new Promise((resolve, reject) => {
      const socket = new WsClient("ws://rex/api/control", PROTOCOL, {
        createConnection: () => net.createConnection({ path: this.socketPath }), perMessageDeflate: false, handshakeTimeout: this.timeoutMs,
      });
      let welcomed = false;
      const timer = setTimeout(() => socket.terminate(), this.timeoutMs);
      socket.on("open", () => socket.send(JSON.stringify({ type: "hello", api_revision: API_REVISION,
        client: { kind: "cli", platform: process.platform, name: "openrig", version: "1" } })));
      socket.on("message", (data: Buffer) => {
        let message: { type?: string; id?: string; payload?: unknown; error?: { code?: string; message?: string } };
        try { message = JSON.parse(data.toString()) as typeof message; } catch { return; }
        if (message.type === "welcome") { welcomed = true; clearTimeout(timer); resolve(socket); return; }
        const waiting = message.type === "response" && message.id ? this.pending.get(message.id) : undefined;
        if (!waiting) return;
        this.pending.delete(message.id!);
        clearTimeout(waiting.timer);
        if (message.error) waiting.reject(new RexRpcError(message.error.code ?? "rpc_error", message.error.message ?? "Rex refused the request"));
        else waiting.resolve(message.payload ?? {});
      });
      socket.on("error", (err: NodeJS.ErrnoException) => {
        if (!welcomed) reject(new RexRpcError("unavailable", `no Rex server answers at ${this.socketPath}: ${err.code ?? err.message}`));
      });
      socket.on("close", () => {
        clearTimeout(timer);
        if (!welcomed) { reject(new RexRpcError("unavailable", `the Rex server at ${this.socketPath} closed the connection before it was ready`)); return; }
        // Requests carry the socket they went out on, so only this connection's fail.
        for (const [id, waiting] of this.pending) {
          if (!id.startsWith(`${socketTag(socket)}-`)) continue;
          this.pending.delete(id);
          clearTimeout(waiting.timer);
          waiting.reject(new RexRpcError("connection_lost", "the connection to Rex closed before it answered; the request may have been applied"));
        }
        void this.connecting?.then((current) => { if (current.socket === socket) this.connecting = null; }, () => {});
      });
    });
  }

  private request<T>(socket: WsClient, method: string, payload: Record<string, unknown>): Promise<T> {
    const id = `${socketTag(socket)}-${this.nextId++}`;
    const body = JSON.stringify({ type: "request", id, method, payload });
    if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) {
      return Promise.reject(new RexRpcError("too_large", "the text is larger than Rex accepts in one request (1 MB); nothing was sent"));
    }
    if (socket.readyState !== WsClient.OPEN) return Promise.reject(new RexRpcError("unavailable", "the connection to Rex is closed"));
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RexRpcError("timeout", `Rex didn't answer ${method} within ${this.timeoutMs} ms; it may have been applied`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      socket.send(body);
    });
  }
}

const socketTags = new WeakMap<WsClient, number>();
let lastSocketTag = 0;
function socketTag(socket: WsClient): number {
  let tag = socketTags.get(socket);
  if (tag === undefined) { tag = ++lastSocketTag; socketTags.set(socket, tag); }
  return tag;
}
