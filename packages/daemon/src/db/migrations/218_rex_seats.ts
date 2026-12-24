import type { Migration } from "../migrate.js";

/**
 * Which Rex terminal (block) runs each seat, for `terminal.backend = "rex"`. Rex has no key/value labels, so what
 * herdr-core keeps in a terminal's labels is kept here. `instance_id` is the Rex server's run: a restarted server brings
 * tabs back under the same ids with plain shells in them, so a row from another run no longer names a running seat.
 * `identity` holds only the seat's OpenRig identity variables, never its whole environment: that one carries tokens.
 */
export const rexSeatsSchema: Migration = {
  name: "218_rex_seats.sql",
  sql: `
    CREATE TABLE rex_rig_sessions (
      rig TEXT PRIMARY KEY,
      session_id TEXT NOT NULL
    );
    CREATE TABLE rex_seats (
      seat TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      block_id TEXT NOT NULL UNIQUE,
      instance_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      options TEXT NOT NULL DEFAULT '{}',
      identity TEXT NOT NULL DEFAULT '{}'
    );
  `,
};
