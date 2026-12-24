import type Database from "better-sqlite3";
import type { ProcessIdentity } from "./rex-seat-process.js";

/** The Rex terminal a seat runs in (table rex_seats). */
export interface RexSeatRecord {
  seat: string;
  /** OpenRig's name for the seat's place (`%N`). It stays when the terminal behind it is replaced. */
  pane: string;
  sessionId: string;
  blockId: string;
  /** The Rex server run it was started in. */
  instanceId: string;
  /** The terminal's own process, a shell; null until it's known. */
  root: ProcessIdentity | null;
  createdAt: string;
  options: Record<string, string>;
  identity: Record<string, string>;
}

interface Row {
  seat: string; pane: string; session_id: string; block_id: string; instance_id: string; root_pid: number | null; root_start: string | null;
  created_at: string; options: string; identity: string;
}

const toRecord = (row: Row): RexSeatRecord => ({
  seat: row.seat, pane: row.pane, sessionId: row.session_id, blockId: row.block_id, instanceId: row.instance_id,
  root: row.root_pid !== null && row.root_start !== null ? { pid: row.root_pid, start: row.root_start } : null, createdAt: row.created_at,
  options: JSON.parse(row.options) as Record<string, string>, identity: JSON.parse(row.identity) as Record<string, string>,
});

export class RexSeatStore {
  constructor(private readonly db: Database.Database) {}

  all(): RexSeatRecord[] {
    return (this.db.prepare("SELECT * FROM rex_seats ORDER BY created_at, seat").all() as Row[]).map(toRecord);
  }

  /** By seat name, pane or block id. */
  find(target: string): RexSeatRecord | null {
    const row = this.db.prepare("SELECT * FROM rex_seats WHERE seat = ? OR pane = ? OR block_id = ?").get(target, target, target) as Row | undefined;
    return row ? toRecord(row) : null;
  }

  save(record: RexSeatRecord): void {
    this.db.prepare(`INSERT OR REPLACE INTO rex_seats (seat, pane, session_id, block_id, instance_id, root_pid, root_start, created_at, options, identity)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(record.seat, record.pane, record.sessionId, record.blockId, record.instanceId,
      record.root?.pid ?? null, record.root?.start ?? null, record.createdAt, JSON.stringify(record.options), JSON.stringify(record.identity));
  }

  /** Only that block's record: the seat may have been started again since. */
  remove(blockId: string): void { this.db.prepare("DELETE FROM rex_seats WHERE block_id = ?").run(blockId); }

  /** A pane name never used before. */
  newPane(): string {
    return `%${(this.db.prepare("UPDATE rex_pane_sequence SET last = last + 1 RETURNING last").get() as { last: number }).last}`;
  }

  /** Two seats exchange terminals in one step, each only while it still has the pane the caller read. The name keeps its
   *  options and identity, as a tmux session does when panes are swapped. */
  exchange(one: { seat: string; pane: string }, other: { seat: string; pane: string }): [RexSeatRecord, RexSeatRecord] | null {
    return this.db.transaction((): [RexSeatRecord, RexSeatRecord] | null => {
      const a = this.find(one.seat), b = this.find(other.seat);
      if (!a || !b || a.pane !== one.pane || b.pane !== other.pane) return null;
      const move = (name: RexSeatRecord, terminal: RexSeatRecord): RexSeatRecord =>
        ({ ...terminal, seat: name.seat, options: name.options, identity: name.identity });
      const moved: [RexSeatRecord, RexSeatRecord] = [move(a, b), move(b, a)];
      this.remove(a.blockId);
      this.remove(b.blockId);
      moved.forEach((record) => this.save(record));
      return moved;
    })();
  }

  rigSession(rig: string): string | null {
    return (this.db.prepare("SELECT session_id FROM rex_rig_sessions WHERE rig = ?").get(rig) as { session_id: string } | undefined)?.session_id ?? null;
  }

  setRigSession(rig: string, sessionId: string): void {
    this.db.prepare("INSERT OR REPLACE INTO rex_rig_sessions (rig, session_id) VALUES (?, ?)").run(rig, sessionId);
  }
}
