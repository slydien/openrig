import type { Migration } from "../migrate.js";

/** A terminal's id names its backend: herdr-core's are `t31` or `machine/t31`, Rex's panes start above %1000000 (a seat
 *  of the first Rex version was bound to its block id), and any other `%N` is tmux's. */
const backendOf = (pane: string) => `CASE
      WHEN ${pane} LIKE '\\%%' ESCAPE '\\' THEN CASE WHEN CAST(SUBSTR(${pane}, 2) AS INTEGER) > 1000000 THEN 'rex' ELSE 'tmux' END
      WHEN ${pane} GLOB 't[0-9a-z]*' OR ${pane} GLOB '*/t[0-9a-z]*' THEN 'herdr-core'
      WHEN ${pane} IN (SELECT pane FROM rex_seats) THEN 'rex' END`;

const follow = (event: string) => `
      AFTER ${event} ON bindings WHEN NEW.attachment_type = 'tmux' AND ${backendOf("NEW.tmux_pane")} IS NOT NULL
      BEGIN
        INSERT OR REPLACE INTO terminal_backend_in_use (id, backend) VALUES (1, ${backendOf("NEW.tmux_pane")});
      END;`;

/**
 * The terminal backend this daemon's seats are on, for a daemon with no `terminal.backend` setting. Rex became the default
 * with this migration, and a daemon that already has seats keeps them where they are: where its running seats are bound,
 * else its stopped ones, else herdr-core, the default until now. A new database has no row, so it takes the new default.
 * From then on the row follows the seats: it changes only when one is bound to a terminal, never with a setting alone.
 */
export const terminalBackendInUseSchema: Migration = {
  name: "220_terminal_backend_in_use.sql",
  sql: `
    CREATE TABLE terminal_backend_in_use (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      backend TEXT NOT NULL
    );
    INSERT INTO terminal_backend_in_use (id, backend)
    SELECT 1, COALESCE((
      SELECT ${backendOf("b.tmux_pane")} AS backend FROM bindings b
      WHERE b.attachment_type = 'tmux' AND backend IS NOT NULL
      ORDER BY EXISTS (SELECT 1 FROM sessions s WHERE s.node_id = b.node_id AND s.status NOT IN ('exited', 'superseded', 'detached')) DESC,
        datetime(b.updated_at) DESC, b.rowid DESC LIMIT 1
    ), 'herdr-core')
    WHERE EXISTS (SELECT 1 FROM sessions);
    CREATE TRIGGER terminal_backend_in_use_bound${follow("INSERT")}
    CREATE TRIGGER terminal_backend_in_use_rebound${follow("UPDATE OF tmux_pane")}
  `,
};
