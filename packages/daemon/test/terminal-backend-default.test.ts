import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { migrate } from "../src/db/migrate.js";
import { recordTerminalBackendInUse, terminalBackendInUse } from "../src/domain/terminal-backend.js";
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

it("names the seats still running in the backend a chosen setting leaves", () => {
  const db = new Database(":memory:");
  migrate(db, before);
  seat(db, "a", "t31");
  seat(db, "b", null, undefined, "exited");
  migrate(db, ALL_MIGRATIONS);
  expect(recordTerminalBackendInUse(db, "herdr-core")).toEqual([]);
  expect(recordTerminalBackendInUse(db, "rex")).toEqual(["a@app"]);
  expect(terminalBackendInUse(db)).toBe("rex");
});
