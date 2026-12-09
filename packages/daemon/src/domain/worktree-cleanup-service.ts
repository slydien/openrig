// Removes the git worktrees OpenRig teams worked in once their work has landed.
//
// Every pass looks at the repositories behind every seat's working folder (remembered across passes, so a removed
// rig's repository is still looked at) and removes a linked worktree, then its branch, only when all of this holds:
//   1. no seat of a rig that still exists (not archived) works in it;
//   2. its work landed: the branch's pull request was merged with exactly this HEAD, or the branch has commits of
//      its own (its reflog records one) and all of them are in origin's default branch after a fetch. A freshly
//      created worktree has no commits of its own, so it never reads as finished;
//   3. nothing would be lost: no uncommitted or untracked change, except the files OpenRig itself writes into a
//      seat's folder (CLAUDE.md, .mcp.json, .claude/, .openrig/).
// A worktree kept for a reason a person must look at (uncommitted changes, commits not in the merged PR) is logged
// once. The main checkout, locked worktrees and detached HEADs are never touched.
//
// OPENRIG_WORKTREE_CLEANUP=off turns it off.
import type Database from "better-sqlite3";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const WORKTREE_CLEANUP_EVERY_MS = 10 * 60_000;
/** Untracked paths OpenRig writes into a seat's folder: they never make a worktree dirty. */
export const OPENRIG_WRITTEN_PATHS = ["CLAUDE.md", "AGENTS.md", ".mcp.json", ".claude/", ".openrig/", ".agents/plugins.json", ".agents/plugins/"] as const;

export interface RunResult { code: number; stdout: string; stderr: string }
export type Run = (command: string, args: readonly string[], opts: { cwd: string; timeoutMs: number }) => Promise<RunResult>;

export const runCommand: Run = (command, args, opts) => new Promise(resolve => {
  execFile(command, [...args], { cwd: opts.cwd, timeout: opts.timeoutMs, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
    (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
});

export function worktreeCleanupEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.OPENRIG_WORKTREE_CLEANUP?.trim().toLowerCase();
  return !(value === "off" || value === "0" || value === "false");
}

export interface Worktree { path: string; head: string; branch: string | null; locked: boolean; prunable: boolean }

export function parseWorktreeList(porcelain: string): Worktree[] {
  return porcelain.split(/\n\s*\n/).map(block => block.trim()).filter(Boolean).map(block => {
    const lines = block.split("\n");
    const get = (key: string) => lines.find(line => line === key || line.startsWith(`${key} `))?.slice(key.length + 1) ?? "";
    const branch = get("branch").replace(/^refs\/heads\//, "");
    return { path: get("worktree"), head: get("HEAD"), branch: branch || null,
      locked: lines.some(line => line.startsWith("locked")), prunable: lines.some(line => line.startsWith("prunable")) };
  }).filter(worktree => worktree.path);
}

/** `git status --porcelain` lines that would lose work, leaving out the untracked files OpenRig writes. */
export function dirtyLines(porcelain: string): string[] {
  return porcelain.split("\n").filter(Boolean).filter(line => {
    if (!line.startsWith("?? ")) return true;
    const file = line.slice(3).replace(/^"|"$/g, "");
    return !OPENRIG_WRITTEN_PATHS.some(own => own.endsWith("/") ? file === own || file.startsWith(own) : file === own);
  });
}

const inside = (dir: string, root: string) => {
  const rel = path.relative(path.resolve(root), path.resolve(dir));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

export function slugOf(url: string): string | null {
  const m = url.trim().replace(/\/+$/, "").match(/github\.com(?::\d+)?[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/i);
  return m ? m[1]! : null;
}

export interface WorktreeCleanupDeps {
  db: Database.Database;
  /** Where the repositories seen so far are remembered. */
  statePath: string;
  run?: Run;
  log?: (line: string) => void;
  enabled?: () => boolean;
}

export type CleanupOutcome =
  | { path: string; action: "removed"; branch: string; why: string }
  | { path: string; action: "kept"; why: string };

export class WorktreeCleanupService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private pass: Promise<CleanupOutcome[]> | null = null;
  private readonly warned = new Set<string>();
  private readonly run: Run;
  private readonly log: (line: string) => void;

  constructor(private readonly deps: WorktreeCleanupDeps) {
    this.run = deps.run ?? runCommand;
    this.log = deps.log ?? (line => console.log(`[worktree-cleanup] ${line}`));
  }

  start(): void {
    if (this.timer || !(this.deps.enabled ?? worktreeCleanupEnabled)()) return;
    const tick = () => { void this.tick().catch(error => this.log(`pass failed: ${(error as Error).message}`)); };
    this.timer = setInterval(tick, WORKTREE_CLEANUP_EVERY_MS);
    this.timer.unref();
    setTimeout(tick, 60_000).unref();
  }

  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }
  drain(): Promise<unknown> { return this.pass ?? Promise.resolve(); }

  tick(): Promise<CleanupOutcome[]> {
    if (this.pass) return this.pass;
    this.pass = this.sweep().finally(() => { this.pass = null; });
    return this.pass;
  }

  private git(cwd: string, args: string[], timeoutMs = 30_000) { return this.run("git", args, { cwd, timeoutMs }); }

  /** Seat folders: those of rigs that still exist (in use) and all of them (to find repositories). */
  private seatFolders(): { inUse: string[]; all: string[] } {
    const rows = this.deps.db.prepare(
      "SELECT n.cwd AS cwd, r.archived_at AS archived FROM nodes n JOIN rigs r ON r.id = n.rig_id WHERE n.cwd IS NOT NULL AND n.cwd != ''",
    ).all() as Array<{ cwd: string; archived: string | null }>;
    return { inUse: rows.filter(row => !row.archived).map(row => row.cwd), all: rows.map(row => row.cwd) };
  }

  private readRepos(): string[] {
    try {
      const data = JSON.parse(fs.readFileSync(this.deps.statePath, "utf8")) as { repos?: unknown };
      return Array.isArray(data.repos) ? data.repos.filter((repo): repo is string => typeof repo === "string") : [];
    } catch { return []; }
  }

  private writeRepos(repos: string[]): void {
    try {
      fs.mkdirSync(path.dirname(this.deps.statePath), { recursive: true });
      fs.writeFileSync(this.deps.statePath, `${JSON.stringify({ repos }, null, 2)}\n`);
    } catch (error) { this.log(`couldn't save ${this.deps.statePath}: ${(error as Error).message}`); }
  }

  /** The main checkouts behind the seat folders, plus those seen before that still exist. */
  private async repositories(folders: string[]): Promise<string[]> {
    const repos = new Set(this.readRepos().filter(repo => fs.existsSync(path.join(repo, ".git"))));
    for (const folder of new Set(folders)) {
      if (!fs.existsSync(folder)) continue;
      const r = await this.git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"], 10_000);
      const common = r.stdout.trim();
      if (r.code === 0 && common.endsWith(`${path.sep}.git`)) repos.add(common.slice(0, -5));
    }
    const list = [...repos].sort();
    this.writeRepos(list);
    return list;
  }

  private keep(key: string, outcome: CleanupOutcome & { action: "kept" }, warn: boolean): CleanupOutcome {
    if (warn && !this.warned.has(key)) { this.warned.add(key); this.log(`kept ${outcome.path}: ${outcome.why}`); }
    return outcome;
  }

  private async sweep(): Promise<CleanupOutcome[]> {
    const { inUse, all } = this.seatFolders();
    const outcomes: CleanupOutcome[] = [];
    for (const repo of await this.repositories(all)) {
      const list = await this.git(repo, ["worktree", "list", "--porcelain"]);
      if (list.code !== 0) continue;
      const linked = parseWorktreeList(list.stdout).filter(w => path.resolve(w.path) !== path.resolve(repo));
      if (!linked.length) continue;
      const fetched = (await this.git(repo, ["fetch", "--quiet", "--prune", "origin"], 120_000)).code === 0;
      const defaultRef = (await this.git(repo, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"])).stdout.trim();
      // The configured URL, not `remote get-url`: that one applies url.*.insteadOf rewrites.
      const slug = slugOf((await this.git(repo, ["config", "--get", "remote.origin.url"])).stdout);
      for (const worktree of linked) {
        const outcome = await this.consider(repo, worktree, { inUse, fetched, defaultRef, slug });
        if (outcome) outcomes.push(outcome);
      }
    }
    return outcomes;
  }

  private async consider(repo: string, w: Worktree, ctx: { inUse: string[]; fetched: boolean; defaultRef: string; slug: string | null }): Promise<CleanupOutcome | null> {
    if (w.locked || w.prunable || !w.branch || !fs.existsSync(w.path)) return null;
    if (ctx.inUse.some(folder => inside(folder, w.path))) return null;

    const landed = await this.landed(repo, w, ctx);
    if (!landed.ok) return landed.warn ? this.keep(`${w.path}#${w.head}`, { path: w.path, action: "kept", why: landed.why }, true) : null;

    const status = await this.git(w.path, ["status", "--porcelain", "--untracked-files=all"]);
    if (status.code !== 0) return null;
    const dirty = dirtyLines(status.stdout);
    if (dirty.length) {
      return this.keep(`${w.path}#dirty`, { path: w.path, action: "kept",
        why: `${landed.why}, but it has uncommitted changes (${dirty.slice(0, 3).map(line => line.slice(3)).join(", ")}${dirty.length > 3 ? ", ..." : ""}); remove it yourself when done` }, true);
    }

    // Only OpenRig's own untracked files can remain, so --force loses nothing else.
    const removed = await this.git(repo, ["worktree", "remove", "--force", w.path], 120_000);
    if (removed.code !== 0) {
      return this.keep(`${w.path}#remove`, { path: w.path, action: "kept", why: `couldn't remove it: ${removed.stderr.trim().split("\n")[0]}` }, true);
    }
    await this.git(repo, ["worktree", "prune"]);
    await this.git(repo, ["branch", "-D", w.branch]);
    this.log(`removed ${w.path} and branch ${w.branch}: ${landed.why}`);
    return { path: w.path, action: "removed", branch: w.branch, why: landed.why };
  }

  private async landed(repo: string, w: Worktree, ctx: { fetched: boolean; defaultRef: string; slug: string | null }):
    Promise<{ ok: true; why: string } | { ok: false; why: string; warn: boolean }> {
    if (ctx.slug) {
      const pr = await this.run("gh", ["pr", "list", "--repo", ctx.slug, "--head", w.branch!, "--state", "merged", "--json", "number,headRefOid", "--limit", "1"], { cwd: repo, timeoutMs: 30_000 });
      let merged: { number: number; headRefOid: string } | undefined;
      try { merged = pr.code === 0 ? (JSON.parse(pr.stdout || "[]") as Array<{ number: number; headRefOid: string }>)[0] : undefined; } catch { merged = undefined; }
      if (merged) {
        if (merged.headRefOid === w.head) return { ok: true, why: `PR #${merged.number} was merged` };
        return { ok: false, warn: true, why: `PR #${merged.number} was merged, but the worktree has commits that weren't in it (${w.head.slice(0, 8)} ≠ ${merged.headRefOid.slice(0, 8)})` };
      }
    }
    if (!ctx.fetched || !ctx.defaultRef) return { ok: false, warn: false, why: "origin's default branch is unknown" };
    // Commits of its own: a freshly created branch only records its creation in its reflog.
    const reflog = await this.git(repo, ["reflog", "show", "--format=%gs", `refs/heads/${w.branch}`]);
    const ownCommits = reflog.code === 0 && reflog.stdout.split("\n").some(line => /^(commit|merge|cherry-pick|rebase|revert|pull|reset)/.test(line));
    if (!ownCommits) return { ok: false, warn: false, why: "no commits of its own yet" };
    const ancestor = await this.git(repo, ["merge-base", "--is-ancestor", w.head, ctx.defaultRef]);
    if (ancestor.code === 0) return { ok: true, why: `its commits are in ${ctx.defaultRef.replace(/^refs\/remotes\//, "")}` };
    return { ok: false, warn: false, why: "its commits aren't in origin's default branch yet" };
  }
}
