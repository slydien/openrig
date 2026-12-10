// Pure protocol & configuration helpers for Google Antigravity CLI (`agy`) seats.
// Owns per-seat state paths, sidecar JSON parsing, launch-only `--settings` generation,
// per-seat Antigravity plugin/hook/MCP structure, and launch command construction.

import nodePath from "node:path";
import { shellQuote } from "./shell-quote.js";
import { antigravityPostureArgs, type ResolvedLaunchPosture } from "./yolo-mode.js";

export interface AntigravitySeatPaths {
  seatRoot: string;
  statePath: string;
  settingsPath: string;
  pluginDir: string;
  pluginManifestPath: string;
  hooksPath: string;
  mcpConfigPath: string;
  skillsDir: string;
}

export function antigravitySeatPaths(stateRoot: string, sessionName: string): AntigravitySeatPaths {
  const safe = sessionName.replace(/[^A-Za-z0-9._@-]/g, "_");
  const seatRoot = nodePath.join(stateRoot, safe);
  const pluginDir = nodePath.join(seatRoot, "plugin");
  return {
    seatRoot,
    statePath: nodePath.join(seatRoot, "seat-state.json"),
    settingsPath: nodePath.join(seatRoot, "launch-settings.json"),
    pluginDir,
    pluginManifestPath: nodePath.join(pluginDir, "plugin.json"),
    hooksPath: nodePath.join(pluginDir, "hooks.json"),
    mcpConfigPath: nodePath.join(pluginDir, "mcp_config.json"),
    skillsDir: nodePath.join(pluginDir, "skills"),
  };
}

export interface AntigravitySeatState {
  ready: boolean;
  exited?: boolean;
  launchId: string;
  nodeId?: string;
  generation?: string;
  conversationId?: string;
  transcriptPath?: string;
  modelName?: string;
  pid?: number | null;
  updatedAt: string;
}

export function buildPendingAntigravitySeatState(
  launchId: string,
  updatedAt: string,
  opts: { nodeId?: string; generation?: string; conversationId?: string } = {},
): AntigravitySeatState {
  return {
    ready: false,
    exited: false,
    launchId,
    ...(opts.nodeId ? { nodeId: opts.nodeId } : {}),
    ...(opts.generation ? { generation: opts.generation } : {}),
    ...(opts.conversationId ? { conversationId: opts.conversationId } : {}),
    pid: null,
    updatedAt,
  };
}

export function parseAntigravitySeatState(raw: string): AntigravitySeatState | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.launchId !== "string" || typeof obj.ready !== "boolean" || typeof obj.updatedAt !== "string") {
      return null;
    }
    return {
      ready: obj.ready,
      exited: typeof obj.exited === "boolean" ? obj.exited : false,
      launchId: obj.launchId,
      ...(typeof obj.nodeId === "string" ? { nodeId: obj.nodeId } : {}),
      ...(typeof obj.generation === "string" ? { generation: obj.generation } : {}),
      ...(typeof obj.conversationId === "string" && obj.conversationId ? { conversationId: obj.conversationId } : {}),
      ...(typeof obj.transcriptPath === "string" && obj.transcriptPath ? { transcriptPath: obj.transcriptPath } : {}),
      ...(typeof obj.modelName === "string" && obj.modelName ? { modelName: obj.modelName } : {}),
      pid: typeof obj.pid === "number" ? obj.pid : null,
      updatedAt: obj.updatedAt,
    };
  } catch {
    return null;
  }
}

export interface AntigravityLaunchSettingsOpts {
  cwd: string;
  nonInterruptive?: boolean;
  resolvedPosture?: ResolvedLaunchPosture;
  altScreenMode?: "never" | "default" | "always";
  /** Shell command agy runs to render its status line (it reads agy's status line JSON on stdin). */
  statusLineCommand?: string;
  extraSettings?: Record<string, unknown>;
}

/**
 * Session-only `--settings` object passed to `agy --settings <file>`.
 * Never edits `~/.gemini/antigravity-cli/settings.json`.
 */
export function buildAntigravityLaunchSettings(opts: AntigravityLaunchSettingsOpts): Record<string, unknown> {
  const autoArtifacts = opts.nonInterruptive === true || opts.resolvedPosture === "full_bypass";
  return {
    altScreenMode: opts.altScreenMode ?? "never",
    showTips: false,
    showFeedbackSurvey: false,
    queuedMessages: "queue",
    trustedWorkspaces: [opts.cwd],
    ...(autoArtifacts ? { artifactReviewPolicy: "always-proceed" } : {}),
    ...(opts.statusLineCommand ? { statusLine: { type: "command", command: opts.statusLineCommand } } : {}),
    ...(opts.extraSettings ?? {}),
  };
}

export interface AntigravityHooksConfigOpts {
  nodeExecutable: string;
  activityRelayPath: string;
  teamPermissionsPath?: string;
  policyKind?: "kernel" | "team";
}

/**
 * Native Antigravity `hooks.json` map placed at the seat plugin root (`<pluginDir>/hooks.json`).
 * Antigravity native plugins strictly require `hooks.json` at the plugin root.
 */
export function buildAntigravityHooksJson(opts: AntigravityHooksConfigOpts): Record<string, unknown> {
  const relayCmd = [opts.nodeExecutable, opts.activityRelayPath].map(shellQuote).join(" ");
  const relayHandler = { type: "command", command: relayCmd, timeout: 5 };

  // Per Antigravity hooks.json spec: SessionStart/PreInvocation/PostInvocation/Stop take a flat list of
  // handler objects, while PreToolUse/PostToolUse use grouped { matcher, hooks } objects.
  const hooks: Record<string, unknown> = {
    "openrig-activity": {
      SessionStart: [relayHandler],
      PreInvocation: [relayHandler],
      PostInvocation: [relayHandler],
      PreToolUse: [{ matcher: "*", hooks: [relayHandler] }],
      PostToolUse: [{ matcher: "*", hooks: [relayHandler] }],
      Stop: [relayHandler],
    },
  };

  if (opts.teamPermissionsPath && opts.policyKind) {
    const policyCmd = [opts.nodeExecutable, opts.teamPermissionsPath, opts.policyKind].map(shellQuote).join(" ");
    hooks["openrig-permissions"] = {
      PreToolUse: [
        {
          matcher: "run_command",
          hooks: [{ type: "command", command: policyCmd, timeout: 5 }],
        },
      ],
    };
  }

  return hooks;
}

export interface AntigravityLaunchCommandOpts {
  agyCommand?: string;
  settingsPath: string;
  statePath: string;
  launchId: string;
  model?: string;
  effort?: string;
  resumeToken?: string;
  initialPrompt?: string;
  resolvedPosture?: ResolvedLaunchPosture;
  permissionMode?: string;
  sandbox?: boolean;
  env?: NodeJS.ProcessEnv;
  launchWrapper?: readonly string[];
}

export function buildAntigravityArgv(opts: AntigravityLaunchCommandOpts): string[] {
  const agy = opts.agyCommand ?? "agy";
  const args: string[] = [
    agy,
    ...antigravityPostureArgs(opts.env, opts.resolvedPosture, opts.permissionMode, { sandbox: opts.sandbox }),
    "--settings",
    opts.settingsPath,
  ];
  if (opts.model?.trim()) {
    args.push("--model", opts.model.trim());
  }
  if (opts.effort?.trim()) {
    args.push("--effort", opts.effort.trim());
  }
  if (opts.resumeToken?.trim()) {
    args.push("--conversation", opts.resumeToken.trim());
  }
  if (opts.initialPrompt?.trim()) {
    args.push("--prompt-interactive", opts.initialPrompt.trim());
  }
  return opts.launchWrapper?.length ? [...opts.launchWrapper, ...args] : args;
}

export function buildAntigravityLaunchCommand(opts: AntigravityLaunchCommandOpts): string {
  const argv = buildAntigravityArgv(opts);
  const envPrefix = [
    `OPENRIG_RUNTIME=antigravity`,
    `OPENRIG_ANTIGRAVITY_STATE_FILE=${shellQuote(opts.statePath)}`,
    `OPENRIG_ANTIGRAVITY_LAUNCH_ID=${shellQuote(opts.launchId)}`,
  ].join(" ");
  return `${envPrefix} ${argv.map(shellQuote).join(" ")}`;
}

/** Valid Antigravity CLI effort values (from `agy --help`). */
export const ANTIGRAVITY_EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"] as const;
