import type Database from "better-sqlite3";

/** The Rex terminal a seat was started in (table rex_seats). */
export interface RexSeatRecord {
  seat: string;
  sessionId: string;
  blockId: string;
  /** The Rex server run it was started in. */
  instanceId: string;
  createdAt: string;
  options: Record<string, string>;
  identity: Record<string, string>;
}

interface Row { seat: string; session_id: string; block_id: string; instance_id: string; created_at: string; options: string; identity: string }

const toRecord = (row: Row): RexSeatRecord => ({
  seat: row.seat, sessionId: row.session_id, blockId: row.block_id, instanceId: row.instance_id, createdAt: row.created_at,
  options: JSON.parse(row.options) as Record<string, string>, identity: JSON.parse(row.identity) as Record<string, string>,
});

export class RexSeatStore {
  constructor(private readonly db: Database.Database) {}

  all(): RexSeatRecord[] {
    return (this.db.prepare("SELECT * FROM rex_seats ORDER BY created_at, seat").all() as Row[]).map(toRecord);
  }

  /** By seat name or by block id. */
  find(target: string): RexSeatRecord | null {
    const row = this.db.prepare("SELECT * FROM rex_seats WHERE seat = ? OR block_id = ?").get(target, target) as Row | undefined;
    return row ? toRecord(row) : null;
  }

  save(record: RexSeatRecord): void {
    this.db.prepare(`INSERT OR REPLACE INTO rex_seats (seat, session_id, block_id, instance_id, created_at, options, identity)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(record.seat, record.sessionId, record.blockId, record.instanceId, record.createdAt,
      JSON.stringify(record.options), JSON.stringify(record.identity));
  }

  /** Only that block's record: the seat may have been started again since. */
  remove(blockId: string): void { this.db.prepare("DELETE FROM rex_seats WHERE block_id = ?").run(blockId); }

  rigSession(rig: string): string | null {
    return (this.db.prepare("SELECT session_id FROM rex_rig_sessions WHERE rig = ?").get(rig) as { session_id: string } | undefined)?.session_id ?? null;
  }

  setRigSession(rig: string, sessionId: string): void {
    this.db.prepare("INSERT OR REPLACE INTO rex_rig_sessions (rig, session_id) VALUES (?, ?)").run(rig, sessionId);
  }
}
