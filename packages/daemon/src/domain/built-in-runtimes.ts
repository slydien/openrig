/** Canonical runtime name for Google Antigravity CLI (`agy`). */
export const ANTIGRAVITY_RUNTIME = "antigravity" as const;

/** CLI/spec aliases mapped to their canonical built-in runtime name. */
const RUNTIME_ALIASES: Readonly<Record<string, string>> = {
  agy: ANTIGRAVITY_RUNTIME,
};

/** Normalize a runtime alias (e.g. `agy` → `antigravity`) while preserving unknown/community names. */
export function normalizeRuntimeAlias(runtime: string): string {
  const trimmed = runtime.trim();
  return RUNTIME_ALIASES[trimmed.toLowerCase()] ?? trimmed;
}

/** The runtimes OpenRig ships. Any other runtime name names a community harness (`community-harness-presets.ts`), and a
 *  preset can't take one of these names. */
export const BUILT_IN_RUNTIMES: ReadonlySet<string> = new Set([
  "claude-code", "codex", "antigravity", "pi", "omp", "omp-tui", "terminal", "stub",
]);

/** A runtime name that isn't built in names a community harness. */
export function isCommunityHarnessRuntime(runtime: string | null | undefined): runtime is string {
  return !!runtime && !BUILT_IN_RUNTIMES.has(runtime);
}

/** The community harness a seat runs, from positive provenance only: the session was launched for that app
 *  (the retained session-selection column), and it's still the node's runtime. A free-text runtime name alone, an older session or a
 *  changed runtime gives null, so such a seat is treated as it always was. */
export function communityHarnessOf(communityHarness: string | null | undefined, runtime: string | null | undefined): string | null {
  return communityHarness && communityHarness === runtime ? communityHarness : null;
}
