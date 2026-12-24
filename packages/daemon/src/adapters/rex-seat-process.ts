// The process behind a seat's Rex terminal, read from the system rather than from Rex. When a tab is closed with undo, Rex
// answers `not_found` for its terminal at once but keeps the agent running until the undo time ends, and can't close it.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { readProcessTableCensusNow } from "../domain/process-table.js";

/** One process, told apart from a later one that got the same pid. */
export interface ProcessIdentity { pid: number; start: string }

const POLL_MS = 25;

/** The process that has `pid` now; null when none does (a zombie has ended). Throws when it can't be read. */
export async function processIdentity(pid: number): Promise<ProcessIdentity | null> {
  if (process.platform === "linux") {
    let stat: string;
    try { stat = await readFile(`/proc/${pid}/stat`, "utf8"); }
    catch (err) {
      if (["ENOENT", "ESRCH"].includes((err as NodeJS.ErrnoException).code ?? "")) return null;
      throw err;
    }
    // The name, in parentheses, can hold spaces and parentheses itself. State is field 3 and the start time field 22.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (fields[0] === "Z" || fields[0] === "X") return null;
    return { pid, start: `${(await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim()}:${fields[19]}` };
  }
  return new Promise((resolve, reject) => {
    execFile("ps", ["-o", "state=,lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C" } }, (err, stdout) => {
      const found = /^(\S+)\s+(.+?)\s*$/.exec(stdout);
      // ps exits 1 when no such process exists.
      if (err && err.code !== 1) reject(err);
      else resolve(found && !found[1]!.startsWith("Z") ? { pid, start: found[2]! } : null);
    });
  });
}

export async function isRunning(identity: ProcessIdentity): Promise<boolean> {
  return (await processIdentity(identity.pid))?.start === identity.start;
}

async function signal(identity: ProcessIdentity, name: "SIGHUP" | "SIGKILL"): Promise<void> {
  if (!await isRunning(identity)) return;
  try { process.kill(identity.pid, name); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err; }
}

/** What `root` started that runs in front in its terminal: a seat's agent, or nothing but the shell itself. Only a process
 *  that leads its own group can own the terminal, and only its descendants are the seat's: others may share a terminal. */
async function foregroundOf(root: ProcessIdentity): Promise<ProcessIdentity[]> {
  const { rows } = await readProcessTableCensusNow();
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const own = byPid.get(root.pid);
  if (own?.pgid !== root.pid || own.tpgid === undefined || own.tpgid <= 1) return [];
  const startedByRoot = (pid: number): boolean => {
    const seen = new Set<number>();
    for (let at = byPid.get(pid)?.ppid; at !== undefined && !seen.has(at); at = byPid.get(at)?.ppid) {
      if (at === root.pid) return true;
      seen.add(at);
    }
    return false;
  };
  const front = rows.filter((row) => row.pgid === own.tpgid && startedByRoot(row.pid));
  return (await Promise.all(front.map((row) => processIdentity(row.pid)))).filter((found): found is ProcessIdentity => !!found);
}

/**
 * End a terminal's program and what runs in front in it, as closing the terminal does (SIGHUP; the system passes it on to
 * the foreground), and return once they're gone. One that's still there after `graceMs` is killed. Throws when it can't
 * be shown to have ended: the caller must not start another agent then.
 */
export async function endTerminalProcesses(root: ProcessIdentity, graceMs = 5_000): Promise<void> {
  if (!await isRunning(root)) return;
  const processes = [root, ...await foregroundOf(root)];
  const gone = async (withinMs: number): Promise<boolean> => {
    for (const deadline = Date.now() + withinMs; ; await new Promise((resolve) => setTimeout(resolve, POLL_MS))) {
      const running = await Promise.all(processes.map(isRunning));
      if (!running.includes(true)) return true;
      if (Date.now() >= deadline) return false;
    }
  };
  await signal(root, "SIGHUP");
  if (await gone(graceMs)) return;
  await Promise.all(processes.map((one) => signal(one, "SIGKILL")));
  if (!await gone(2_000)) throw new Error(`the program in the seat's terminal (pid ${root.pid}) didn't end`);
}
