// assets/herdr-app/merge-keys.py: adds OpenRig's missing key bindings to the person's keys.json, never replaces theirs.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ASSETS = join(import.meta.dirname, "..", "assets", "herdr-app");
const SCRIPT = join(ASSETS, "merge-keys.py");
const hasPython = spawnSync("python3", ["--version"]).status === 0;

function run(ours: unknown, theirs: string | null) {
  const dir = mkdtempSync(join(tmpdir(), "merge-keys-"));
  const src = join(dir, "keys.openrig.json");
  const dst = join(dir, "keys.json");
  writeFileSync(src, JSON.stringify(ours));
  if (theirs !== null) writeFileSync(dst, theirs);
  const r = spawnSync("python3", [SCRIPT, src, dst], { encoding: "utf8" });
  return { dir, dst, status: r.status, out: r.stdout, err: r.stderr };
}

describe.skipIf(!hasPython)("merge-keys.py", () => {
  const ours = { "layout:openrig": { "cmd-k": "openrig-topbar.operator", "cmd-shift-]": "openrig-topbar.kernel-next" } };

  it("adds missing bindings, keeps the person's other keys, and backs up the old file", () => {
    const theirs = JSON.stringify({ global: { "ctrl-shift-t": "tab.new" }, "layout:openrig": { "cmd-k": "openrig-topbar.operator" } });
    const r = run(ours, theirs);
    expect(r.status).toBe(0);
    const merged = JSON.parse(readFileSync(r.dst, "utf8"));
    expect(merged.global).toEqual({ "ctrl-shift-t": "tab.new" });
    expect(merged["layout:openrig"]).toEqual(ours["layout:openrig"]);
    expect(r.out).toContain("added layout:openrig cmd-shift-]");
    expect(readdirSync(r.dir).some((f) => f.startsWith("keys.json.bak-openrig-"))).toBe(true);
  });

  it("never replaces a key the person bound to something else, and reports it and terminal-section shadowing", () => {
    const theirs = JSON.stringify({ terminal: { "cmd-shift-]": "terminal" }, global: { "cmd-k": "x" }, "layout:openrig": { "cmd-k": "app.palette" } });
    const r = run(ours, theirs);
    expect(r.status).toBe(0);
    const merged = JSON.parse(readFileSync(r.dst, "utf8"));
    expect(merged["layout:openrig"]["cmd-k"]).toBe("app.palette");
    expect(merged["layout:openrig"]["cmd-shift-]"]).toBe("openrig-topbar.kernel-next");
    expect(r.out).toContain("CONFLICT layout:openrig cmd-k");
    expect(r.out).toContain("NOTE cmd-shift-] is also bound in your 'terminal' section");
    // A global binding doesn't shadow a layout's: no note for it.
    expect(r.out).not.toContain("'global'");
  });

  it("writes nothing when everything is present, never creates a missing file, and refuses a broken one", () => {
    const same = run(ours, JSON.stringify(ours));
    expect(same.out).toContain("already present");
    expect(readdirSync(same.dir).some((f) => f.includes(".bak-openrig-"))).toBe(false);

    const absent = run(ours, null);
    expect(absent.status).toBe(1);
    expect(absent.err).toContain("start herdr-app once");
    expect(readdirSync(absent.dir)).toEqual(["keys.openrig.json"]);

    const broken = run(ours, "{ not json");
    expect(broken.status).toBe(1);
    expect(readFileSync(broken.dst, "utf8")).toBe("{ not json");
  });

  it("the shipped keys file merges cleanly into an empty one", () => {
    const shipped = JSON.parse(readFileSync(join(ASSETS, "keys.openrig.json"), "utf8"));
    const r = run(shipped, "{}");
    expect(r.status).toBe(0);
    expect(JSON.parse(readFileSync(r.dst, "utf8"))).toEqual(shipped);
    execFileSync("python3", ["-m", "py_compile", SCRIPT]);
  });
});
