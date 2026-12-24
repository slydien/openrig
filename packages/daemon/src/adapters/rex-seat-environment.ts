// How a seat's shell gets its environment on Rex. Rex saves a terminal's options, its `env` included, in plain text in its
// state folder, and a seat's environment holds tokens. So the terminal is started with only the path of a one-use named
// pipe; its first command reads the environment from there, and the values are never on disk.

import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { chmod, mkdir, open, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { PARENT_SESSION_ENV_KEYS } from "../domain/parent-session-env.js";
import { shellQuote } from "./shell-quote.js";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const POLL_MS = 25;

// Without its pipe (Rex runs this again only if it restores the terminal's command) this is a plain shell. OSC7577_TOKEN
// is what a program needs to ask Rex to relaunch it after a server restart; only OpenRig restarts a seat.
const BOOTSTRAP = 'if [ -p "$1" ]; then eval "$(/bin/cat "$1")"; fi; unset OSC7577_TOKEN; if [ -n "$3" ]; then exec "$2" -l -c "$3"; fi; exec "$2" -l';

/** The terminal's command: read the environment from `pipe`, then become the login shell, or run `command` with it. */
export function seatShellCommand(pipe: string, shell: string, command?: string): string[] {
  return ["/bin/sh", "-c", BOOTSTRAP, "openrig-seat", pipe, shell, ...(command ? [command] : [])];
}

/** The shell text that gives a seat its environment. What the Rex server itself was started with (another OpenRig's
 *  variables, a parent agent's or terminal's identity) goes first; REX_* stays, since it names this terminal. */
export function seatEnvironmentScript(env: Readonly<Record<string, string>>): string {
  const invalid = Object.keys(env).filter((name) => !NAME.test(name));
  if (invalid.length > 0) throw new Error(`not usable as environment variable names: ${invalid.join(", ")}`);
  const inherited = [...PARENT_SESSION_ENV_KEYS.filter((name) => !name.startsWith("REX_")), "TMUX", "TMUX_PANE"];
  return [
    `unset ${inherited.join(" ")} $(env | sed -n 's/^\\(OPENRIG_[A-Za-z0-9_]*\\)=.*/\\1/p; s/^\\(RIGGED_[A-Za-z0-9_]*\\)=.*/\\1/p')`,
    ...Object.entries(env).map(([name, value]) => `export ${name}=${shellQuote(value)}`),
    "",
  ].join("\n");
}

export interface SeatEnvironmentPipe {
  path: string;
  /** Resolves once a shell has taken the whole environment; rejects when none did in time. */
  deliver(script: string, timeoutMs: number): Promise<void>;
  /** Remove the pipe's name. */
  discard(): Promise<void>;
}

export async function createSeatEnvironmentPipe(dir: string): Promise<SeatEnvironmentPipe> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const file = path.join(dir, randomUUID());
  await new Promise<void>((resolve, reject) => {
    execFile("mkfifo", ["-m", "600", file], (err, _stdout, stderr) => err ? reject(new Error(`mkfifo: ${stderr.trim() || err.message}`)) : resolve());
  });
  const pause = () => new Promise<void>((resolve) => setTimeout(resolve, POLL_MS));
  return {
    path: file,
    async deliver(script, timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      // Non-blocking: a plain open would hold one of the daemon's few I/O threads until a reader comes.
      const attempt = async <T>(step: () => Promise<T>, retry: string): Promise<T> => {
        for (;;) {
          try { return await step(); }
          catch (err) {
            if ((err as NodeJS.ErrnoException).code !== retry) throw err;
            if (Date.now() >= deadline) throw new Error(`the terminal's shell didn't read its environment within ${timeoutMs} ms`);
            await pause();
          }
        }
      };
      const handle = await attempt(() => open(file, constants.O_WRONLY | constants.O_NONBLOCK), "ENXIO");
      try {
        let rest = Buffer.from(script, "utf8");
        while (rest.length > 0) {
          const { bytesWritten } = await attempt(() => handle.write(rest), "EAGAIN");
          rest = rest.subarray(bytesWritten);
        }
      } finally { await handle.close(); }
    },
    discard: () => unlink(file).catch(() => {}),
  };
}
