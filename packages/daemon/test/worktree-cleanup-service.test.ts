import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  dirtyLines,
  parseWorktreeList,
  runCommand,
  slugOf,
  worktreeCleanupEnabled,
  WorktreeCleanupService,
  type Run,
} from "../src/domain/worktree-cleanup-service.js";

let tmp: string, repo: string, origin: string, db: Database.Database;
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "worktree-cleanup-")));
  origin = path.join(tmp, "origin.git");
  repo = path.join(tmp, "app");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, repo], { stdio: "ignore" });
  git(repo, "checkout", "-q", "-b", "main");
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  git(repo, "push", "-q", "-u", "origin", "main");
  git(repo, "remote", "set-head", "origin", "main");
  db = new Database(":memory:");
  db.exec("CREATE TABLE rigs (id TEXT PRIMARY KEY, name TEXT, archived_at TEXT); CREATE TABLE nodes (id TEXT PRIMARY KEY, rig_id TEXT, cwd TEXT);");
});
afterEach(() => { db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

function seat(id: string, cwd: string, archived = false) {
  db.prepare("INSERT OR IGNORE INTO rigs (id, name, archived_at) VALUES (?, ?, ?)").run(`rig-${id}`, id, archived ? "2026-12-09" : null);
  db.prepare("INSERT INTO nodes (id, rig_id, cwd) VALUES (?, ?, ?)").run(id, `rig-${id}`, cwd);
}

function worktree(name: string, opts: { commit?: boolean } = {}) {
  const dir = path.join(tmp, `app-${name}`);
  git(repo, "worktree", "add", "-q", "-b", name, dir, "main");
  if (opts.commit) {
    fs.writeFileSync(path.join(dir, `${name}.txt`), name);
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", name);
  }
  return dir;
}

function service(gh: (args: readonly string[]) => string = () => "[]", logs: string[] = []) {
  const run: Run = async (command, args, opts) => command === "gh" ? { code: 0, stdout: gh(args), stderr: "" } : runCommand(command, args, opts);
  return new WorktreeCleanupService({ db, statePath: path.join(tmp, "state", "worktree-cleanup.json"), run, log: line => logs.push(line) });
}

/** origin reads as a GitHub remote (for the PR lookup) while git still fetches from the local bare repository. */
function githubOrigin() {
  git(repo, "config", `url.${origin}.insteadOf`, "git@github.com:slydien/app.git");
  git(repo, "remote", "set-url", "origin", "git@github.com:slydien/app.git");
}

const branches = () => git(repo, "branch", "--format=%(refname:short)").split("\n");

describe("worktree cleanup", () => {
  it("reads worktree lists, OpenRig's own files and GitHub remotes", () => {
    expect(parseWorktreeList("worktree /a\nHEAD 1\nbranch refs/heads/main\n\nworktree /b\nHEAD 2\ndetached\nlocked\n")).toEqual([
      { path: "/a", head: "1", branch: "main", locked: false, prunable: false },
      { path: "/b", head: "2", branch: null, locked: true, prunable: false },
    ]);
    expect(dirtyLines("?? CLAUDE.md\n?? AGENTS.md\n?? .mcp.json\n?? .claude/settings.local.json\n?? .openrig/x\n?? .agents/plugins.json\n?? .agents/plugins/openrig-seat-x/hooks.json\n")).toEqual([]);
    expect(dirtyLines("?? notes.md\n?? .agents/test-command\n M src/a.ts\n")).toEqual(["?? notes.md", "?? .agents/test-command", " M src/a.ts"]);
    expect(slugOf("git@github.com:slydien/app.git")).toBe("slydien/app");
    expect(slugOf("https://github.com/slydien/app")).toBe("slydien/app");
    expect(worktreeCleanupEnabled({})).toBe(true);
    expect(worktreeCleanupEnabled({ OPENRIG_WORKTREE_CLEANUP: "off" })).toBe(false);
  });

  it("removes a finished worktree and its branch once its commits are in origin's default branch", async () => {
    const dir = worktree("feature", { commit: true });
    seat("builder", dir, true); // its rig was archived
    fs.writeFileSync(path.join(dir, "CLAUDE.md"), "<!-- OpenRig -->"); // OpenRig's own file doesn't keep it
    git(repo, "merge", "-q", "--ff-only", "feature");
    git(repo, "push", "-q", "origin", "main");

    const outcomes = await service().tick();
    expect(outcomes).toEqual([expect.objectContaining({ path: dir, action: "removed", branch: "feature" })]);
    expect(fs.existsSync(dir)).toBe(false);
    expect(branches()).toEqual(["main"]);
  });

  it("removes a worktree whose PR was squash-merged with exactly its HEAD", async () => {
    githubOrigin();
    const dir = worktree("squashed", { commit: true });
    seat("builder", dir, true);
    const head = git(dir, "rev-parse", "HEAD");
    const svc = service(args => args.includes("squashed") ? JSON.stringify([{ number: 7, headRefOid: head }]) : "[]");
    expect(await svc.tick()).toEqual([expect.objectContaining({ action: "removed", why: "PR #7 was merged" })]);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("keeps a worktree with commits that weren't in the merged PR, and says so once", async () => {
    githubOrigin();
    const dir = worktree("more", { commit: true });
    seat("builder", dir, true);
    const logs: string[] = [];
    const svc = service(() => JSON.stringify([{ number: 8, headRefOid: "0".repeat(40) }]), logs);
    expect(await svc.tick()).toEqual([expect.objectContaining({ action: "kept" })]);
    await svc.tick();
    expect(logs.filter(line => line.includes("PR #8"))).toHaveLength(1);
    expect(fs.existsSync(dir)).toBe(true);
  });

  it("never touches a worktree a live rig works in, a fresh one, unfinished work or uncommitted changes", async () => {
    const live = worktree("live", { commit: true });
    seat("live-seat", path.join(live, "sub"));
    const fresh = worktree("fresh");
    seat("fresh-seat", fresh, true);
    const unfinished = worktree("unfinished", { commit: true });
    seat("unfinished-seat", unfinished, true);
    const dirty = worktree("dirty", { commit: true });
    seat("dirty-seat", dirty, true);
    for (const branch of ["live", "dirty"]) git(repo, "merge", "-q", "--no-edit", branch);
    git(repo, "push", "-q", "origin", "main");
    fs.writeFileSync(path.join(dirty, "notes.md"), "mine");

    const logs: string[] = [];
    const outcomes = await service(() => "[]", logs).tick();
    expect(outcomes).toEqual([expect.objectContaining({ path: dirty, action: "kept" })]);
    expect(logs.join("\n")).toMatch(/uncommitted changes \(notes\.md\)/);
    for (const dir of [live, fresh, unfinished, dirty]) expect(fs.existsSync(dir)).toBe(true);
    expect(branches().sort()).toEqual(["dirty", "fresh", "live", "main", "unfinished"]);
  });

  it("still cleans up a repository after its rig is gone", async () => {
    const dir = worktree("gone", { commit: true });
    seat("builder", dir);
    const svc = service();
    expect(await svc.tick()).toEqual([]); // in use: remembered, not removed
    db.exec("DELETE FROM nodes; DELETE FROM rigs;");
    git(repo, "merge", "-q", "--ff-only", "gone");
    git(repo, "push", "-q", "origin", "main");
    expect(await svc.tick()).toEqual([expect.objectContaining({ path: dir, action: "removed" })]);
  });
});
