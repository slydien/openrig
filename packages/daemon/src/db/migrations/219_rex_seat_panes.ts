import type { Migration } from "../migrate.js";

/**
 * What replacing a seat's agent on Rex needs. `pane` is OpenRig's own name for the seat's place, in tmux's `%N` form: it
 * stays the same when the Rex terminal behind it is replaced, which a block id can't. The numbers start far above any tmux
 * pane's, so a binding left from the tmux backend never names a Rex seat, and none is used twice.
 * `root_pid` and `root_start` name the terminal's own process (its shell). A tab closed with undo is gone for every Rex
 * call while its agent still runs; the process says so, also to a daemon that started later.
 */
export const rexSeatPanesSchema: Migration = {
  name: "219_rex_seat_panes.sql",
  sql: `
    CREATE TABLE rex_pane_sequence (last INTEGER NOT NULL);
    INSERT INTO rex_pane_sequence (last) VALUES (1000000);
    ALTER TABLE rex_seats ADD COLUMN pane TEXT;
    ALTER TABLE rex_seats ADD COLUMN root_pid INTEGER;
    ALTER TABLE rex_seats ADD COLUMN root_start TEXT;
    UPDATE rex_seats SET pane = block_id;
    CREATE UNIQUE INDEX rex_seats_pane ON rex_seats(pane);
  `,
};
