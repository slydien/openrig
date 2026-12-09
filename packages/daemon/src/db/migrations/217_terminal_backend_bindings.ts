import type { Migration } from "../migrate.js";

/**
 * Adds native herdr-core terminal binding columns onto `bindings` so seats can be hosted
 * directly in herdr-core (with `terminal_address` like `t7` or `ai-dev/t7`) while keeping
 * `tmux` bindings intact for opt-in `terminal.backend = "tmux"` compatibility.
 */
export const terminalBackendBindingsSchema: Migration = {
  name: "217_terminal_backend_bindings.sql",
  sql: `
    ALTER TABLE bindings ADD COLUMN terminal_backend TEXT NOT NULL DEFAULT 'tmux';
    ALTER TABLE bindings ADD COLUMN terminal_address TEXT;
    ALTER TABLE bindings ADD COLUMN terminal_machine TEXT;
    ALTER TABLE bindings ADD COLUMN core_session TEXT;
    CREATE INDEX IF NOT EXISTS idx_bindings_terminal_address ON bindings(terminal_address)
      WHERE terminal_address IS NOT NULL;
  `,
};
