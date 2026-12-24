import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { migrate } from "../src/db/migrate.js";
import { seatsRunningElsewhere, terminalBackendInUse } from "../src/domain/terminal-backend.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { createDaemon } from "../src/startup.js";

const DEFAULT_CHANGED = "220_terminal_backend_in_use.sql";
const before = ALL_MIGRATIONS.slice(0, ALL_MIGRATIONS.findIndex((migration) => migration.name === DEFAULT_CHANGED));
const configFile = () => path.join(process.env.OPENRIG_HOME!, "config.json");
const configured = () => fs.existsSync(configFile()) ? JSON.parse(fs.readFileSync(configFile(), "utf8")).terminal?.backend : undefined;

function seat(db: Database.Database, name: string, pane: string | null, at = "2026-12-01 10:00:00", status = "running"): void {
  db.prepare("INSERT OR IGNORE INTO rigs (id, name) VALUES ('r1', 'app')").run();
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, 'r1', ?, 'claude-code')").run(name, name);
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, ?)").run(`s-${name}`, name, `${name}@app`, status);
  if (pane) db.prepare("INSERT INTO bindings (id, node_id, tmux_session, tmux_pane, updated_at) VALUES (?, ?, ?, ?, ?)").run(`b-${name}`, name, `${name}@app`, pane, at);
}

describe("the update that makes Rex the default", () => {
  const updated = (fill: (db: Database.Database) => void) => {
    const db = new Database(":memory:");
    migrate(db, before);
    fill(db);
    migrate(db, ALL_MIGRATIONS);
    return terminalBackendInUse(db);
  };

  it("keeps each install with seats where its seats are", () => {
    expect(updated((db) => { seat(db, "a", "t31"); seat(db, "b", "t5s"); })).toBe("herdr-core");
    expect(updated((db) => seat(db, "a", "other-host/t5"))).toBe("herdr-core");
    expect(updated((db) => seat(db, "a", "%12"))).toBe("tmux");
    expect(updated((db) => seat(db, "a", "%1000001"))).toBe("rex");
    expect(updated((db) => { seat(db, "a", "%3", "2026-01-01 10:00:00"); seat(db, "b", "t2", "2026-12-01 10:00:00"); })).toBe("herdr-core");
    // A running seat counts before a stopped one's newer terminal.
    expect(updated((db) => { seat(db, "a", "t31", "2026-12-01 10:00:00"); seat(db, "b", "%5", "2026-12-10 10:00:00", "exited"); })).toBe("herdr-core");
  });

  it("keeps the old default for seats that are all stopped, and leaves a new install to the new one", () => {
    expect(updated((db) => seat(db, "a", null, undefined, "exited"))).toBe("herdr-core");
    expect(updated(() => {})).toBeNull();
  });
});

describe("a daemon with no terminal.backend setting", () => {
  let file: string;
  beforeEach(() => {
    file = path.join(fs.mkdtempSync(path.join(process.env.OPENRIG_HOME!, "backend-")), "openrig.sqlite");
    fs.rmSync(configFile(), { force: true });
    vi.stubEnv("OPENRIG_NO_KERNEL", "1");
    vi.stubEnv("OPENRIG_TERMINAL_BACKEND", undefined);
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); fs.rmSync(configFile(), { force: true }); });

  const start = async () => {
    const daemon = await createDaemon({ dbPath: file, cmuxFactory: async () => { throw Object.assign(new Error(""), { code: "ENOENT" }); } });
    try { return (daemon.deps.tmuxAdapter as unknown as { backendKind: string }).backendKind; }
    finally { daemon.eventLoopMonitor.stop(); daemon.db.close(); }
  };
  const warnings = () => vi.mocked(console.warn).mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith("[terminal]"));
  const inDatabase = (step: (db: Database.Database) => void) => { const db = new Database(file); try { step(db); } finally { db.close(); } };

  it("stays on herdr-core after the update when its seats are there, and says so in its config and log", async () => {
    inDatabase((db) => { migrate(db, before); seat(db, "a", "t31"); });
    expect(await start()).toBe("herdr-core");
    expect(configured()).toBe("herdr-core");
    expect(warnings()).toEqual([expect.stringContaining("seats run in herdr-core, so it stays there")]);
    // The setting removed again: still where the seats are.
    fs.rmSync(configFile());
    expect(await start()).toBe("herdr-core");
  }, 60_000);

  it("goes back to its seats after one start with another backend in the environment", async () => {
    inDatabase((db) => { migrate(db, before); seat(db, "a", "t31"); });
    for (const other of ["rex", "tmux"]) {
      vi.stubEnv("OPENRIG_TERMINAL_BACKEND", other);
      expect(await start()).toBe(other);
      expect(configured()).toBeUndefined();
      expect(warnings().join()).toContain("another backend, where it can't see them: a@app");
      vi.stubEnv("OPENRIG_TERMINAL_BACKEND", undefined);
      expect(await start()).toBe("herdr-core");
      fs.rmSync(configFile(), { force: true });
      inDatabase((db) => db.prepare("UPDATE sessions SET status = 'running'").run());
      vi.mocked(console.warn).mockClear();
    }
  }, 60_000);

  it.skipIf(process.platform === "win32")("doesn't keep a backend that was only in the environment, on a new install", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BACKEND", "hc");
    expect(await start()).toBe("herdr-core");
    expect(configured()).toBeUndefined();
    vi.stubEnv("OPENRIG_TERMINAL_BACKEND", undefined);
    expect(await start()).toBe("rex");
  }, 60_000);

  it("stays there when the config can't be written", async () => {
    inDatabase((db) => { migrate(db, before); seat(db, "a", "t31"); });
    vi.spyOn(SettingsStore.prototype, "set").mockImplementation(() => { throw new Error("read-only"); });
    expect(await start()).toBe("herdr-core");
    expect(warnings()).toEqual([expect.stringContaining("couldn't be saved (read-only)")]);
    expect(await start()).toBe("herdr-core");
  }, 60_000);

  it.skipIf(process.platform === "win32")("uses Rex on a new install, writes no setting, and stays there", async () => {
    expect(await start()).toBe("rex");
    inDatabase((db) => seat(db, "a", null, undefined, "failed"));
    expect(await start()).toBe("rex");
    expect(configured()).toBeUndefined();
    expect(warnings()).toEqual([]);
  }, 60_000);
});

it("follows where seats are bound, and names the running ones another backend can't see", () => {
  const db = new Database(":memory:");
  migrate(db, ALL_MIGRATIONS);
  seat(db, "a", "t31");
  expect(terminalBackendInUse(db)).toBe("herdr-core");
  seat(db, "b", null, undefined, "exited");
  expect(seatsRunningElsewhere(db, "herdr-core")).toEqual([]);
  expect(seatsRunningElsewhere(db, "rex")).toEqual(["a@app"]);
  expect(terminalBackendInUse(db)).toBe("herdr-core");
  db.prepare("UPDATE bindings SET tmux_pane = '%1000001'").run();
  expect(terminalBackendInUse(db)).toBe("rex");
  expect(seatsRunningElsewhere(db, "rex")).toEqual([]);
});
