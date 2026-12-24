// The part of the `ws` client the daemon uses: the Rex connection (over a Unix socket, which the global WebSocket can't do)
// and the reverse channel's machine side (its relayed terminal sockets need pause/resume, which the
// global WebSocket doesn't have). `ws` is the library under @hono/node-ws, at the version already locked; it ships no types.
declare module "ws" {
  import type { EventEmitter } from "node:events";
  import type { Duplex } from "node:stream";
  export default class WebSocket extends EventEmitter {
    constructor(url: string, options?: { headers?: Record<string, string> });
    constructor(url: string, protocol: string, options?: { createConnection?: () => Duplex; perMessageDeflate?: boolean; handshakeTimeout?: number });
    static readonly OPEN: number;
    readonly readyState: number;
    send(data: string | Buffer): void;
    close(code?: number, reason?: string): void;
    terminate(): void;
    pause(): void;
    resume(): void;
  }
}
