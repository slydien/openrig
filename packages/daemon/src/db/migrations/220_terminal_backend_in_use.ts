import type { Migration } from "../migrate.js";

/**
 * The terminal backend this daemon's seats run on, for a daemon with no `terminal.backend` setting. Rex became the
 * default with this migration. A daemon that already has seats keeps them where they are: the newest terminal a seat was
 * bound to names its backend (Rex's pane numbers start above 1000000, tmux's are small, herdr-core's have no `%`), and
 * with none bound it's herdr-core, the default until now. A new database has no row, so it takes the new default.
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
      SELECT CASE
        WHEN tmux_pane IN (SELECT pane FROM rex_seats) OR (tmux_pane LIKE '\\%%' ESCAPE '\\' AND CAST(SUBSTR(tmux_pane, 2) AS INTEGER) > 1000000) THEN 'rex'
        WHEN tmux_pane LIKE '\\%%' ESCAPE '\\' THEN 'tmux'
        ELSE 'herdr-core' END
      FROM bindings WHERE attachment_type = 'tmux' AND COALESCE(tmux_pane, '') <> ''
      ORDER BY datetime(updated_at) DESC, rowid DESC LIMIT 1
    ), 'herdr-core')
    WHERE EXISTS (SELECT 1 FROM sessions);
  `,
};
