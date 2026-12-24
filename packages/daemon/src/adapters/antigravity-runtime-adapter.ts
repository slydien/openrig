// Native RuntimeAdapter for Google Antigravity CLI (`agy`).
// Projects guidance into AGENTS.md, installs per-seat skills/hooks/MCP as a native
// Antigravity plugin (registered non-destructively in <cwd>/.agents/plugins.json),
// passes launch-only `--settings` (including `altScreenMode: "never"` for scrollback),
// captures exact conversationId via SessionStart hook sidecar, and supports native
// `--conversation <uuid>` resume.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ForkSource,
  HarnessLaunchResult,
  InstalledResource,
  NodeBinding,
  ProjectionResult,
  ReadinessOptions,
  ReadinessResult,
  ResolvedStartupFile,
  RuntimeAdapter,
  StartupDeliveryResult,
} from "../domain/runtime-adapter.js";
import { isAttentionRequiredReadinessCode, resolveConcreteHint } from "../domain/runtime-adapter.js";
import type { ProjectionPlan } from "../domain/projection-planner.js";
import { validateResumeToken } from "../domain/resume-token-validation.js";
import {
  isPerSeatRoleGuidance,
  mergeManagedBlock,
  perSeatRoleSkipWarning,
} from "../domain/managed-blocks.js";
import { durableNodeExecutable } from "../domain/durable-node-executable.js";
import { assessAntigravityProbe } from "../domain/native-resume-probe.js";
import type { AppliedLaunchObservation } from "../domain/permission-drift.js";
import type { TmuxAdapter } from "./tmux.js";
import {
  antigravitySeatPaths,
  buildAntigravityHooksJson,
  buildAntigravityLaunchCommand,
  buildAntigravityLaunchSettings,
  buildPendingAntigravitySeatState,
  parseAntigravitySeatState,
  type AntigravitySeatState,
} from "./antigravity-seat-protocol.js";
import { antigravityPostureArgs } from "./yolo-mode.js";
import { shellQuote } from "./shell-quote.js";

export type AntigravityTerminalOps = Pick<
  TmuxAdapter,
  "hasSession" | "getPaneCommand" | "capturePaneContent" | "sendShellCommand" | "sendText" | "sendKeys"
>;

export interface AntigravityFsOps {
  exists(p: string): boolean;
  isDirectory?(p: string): boolean;
  readFile(p: string): string;
  writeFile(p: string, content: string, mode?: number): void;
  mkdirp(p: string): void;
  copyFile(src: string, dst: string): void;
  copyDir?(src: string, dst: string): void;
  readdir?(p: string): string[];
}

export function defaultAntigravityFsOps(): AntigravityFsOps {
  return {
    exists: (p) => fs.existsSync(p),
    isDirectory: (p) => {
      try { return fs.statSync(p).isDirectory(); } catch { return false; }
    },
    readFile: (p) => fs.readFileSync(p, "utf8"),
    writeFile: (p, content, mode) => {
      fs.mkdirSync(nodePath.dirname(p), { recursive: true });
      fs.writeFileSync(p, content, mode !== undefined ? { mode } : undefined);
    },
    mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
    copyFile: (src, dst) => {
      fs.mkdirSync(nodePath.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    },
    copyDir: (src, dst) => {
      fs.mkdirSync(dst, { recursive: true });
      fs.cpSync(src, dst, { recursive: true });
    },
    readdir: (p) => (fs.existsSync(p) ? fs.readdirSync(p) : []),
  };
}

export interface AntigravityRuntimeAdapterDeps {
  tmux: AntigravityTerminalOps;
  stateRoot: string;
  fsOps?: AntigravityFsOps;
  agyCommand?: string;
  nodeExecutable?: string;
  activityRelayPath?: string;
  teamPermissionsPath?: string;
  /** Stages OpenRig's status line script and returns its path, or undefined when it can't. The seat's status bar
   *  then shows the provider quotas agy passes to it. */
  stageStatusLineScript?: () => string | undefined;
  sandboxAvailable?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  launchWaitAttempts?: number;
  launchWaitIntervalMs?: number;
}

const DEFAULT_ACTIVITY_RELAY = () =>
  fileURLToPath(new URL("../../assets/antigravity-activity-relay.cjs", import.meta.url));
const DEFAULT_TEAM_PERMISSIONS = () =>
  fileURLToPath(new URL("../../assets/antigravity-team-permissions.cjs", import.meta.url));

function observeAntigravityAppliedLaunch(postureArgs: string[]): AppliedLaunchObservation {
  if (postureArgs.includes("--dangerously-skip-permissions")) {
    return { runtime: "antigravity", axis: "permission", state: "observed", value: "full_bypass" };
  }
  const idx = postureArgs.indexOf("--mode");
  const mode = idx >= 0 ? postureArgs[idx + 1] : null;
  if (mode) {
    const sandbox = postureArgs.includes("--sandbox") ? "+sandbox" : "";
    return { runtime: "antigravity", axis: "permission", state: "observed", value: `${mode}${sandbox}` };
  }
  return { runtime: "antigravity", axis: "permission", state: "unknown", value: null, reason: "unrecognized_launch_argument" };
}

export class AntigravityRuntimeAdapter implements RuntimeAdapter {
  readonly runtime = "antigravity" as const;
  private readonly tmux: AntigravityTerminalOps;
  private readonly stateRoot: string;
  private readonly fsOps: AntigravityFsOps;
  private readonly agyCommand: string;
  private readonly nodeExecutable: string;
  private readonly activityRelayPath: string;
  private readonly teamPermissionsPath: string;
  private readonly stageStatusLineScript: (() => string | undefined) | undefined;
  private readonly sandboxAvailable: () => boolean;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => Date;
  private readonly launchWaitAttempts: number;
  private readonly launchWaitIntervalMs: number;

  constructor(deps: AntigravityRuntimeAdapterDeps) {
    this.tmux = deps.tmux;
    this.stateRoot = deps.stateRoot;
    this.fsOps = deps.fsOps ?? defaultAntigravityFsOps();
    this.agyCommand = deps.agyCommand ?? "agy";
    this.nodeExecutable = deps.nodeExecutable ?? durableNodeExecutable();
    this.activityRelayPath = deps.activityRelayPath ?? DEFAULT_ACTIVITY_RELAY();
    this.teamPermissionsPath = deps.teamPermissionsPath ?? DEFAULT_TEAM_PERMISSIONS();
    this.stageStatusLineScript = deps.stageStatusLineScript;
    this.sandboxAvailable = deps.sandboxAvailable ?? (() => false);
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = deps.now ?? (() => new Date());
    this.launchWaitAttempts = deps.launchWaitAttempts ?? 40;
    this.launchWaitIntervalMs = deps.launchWaitIntervalMs ?? 500;
  }

  paths(sessionName: string) {
    return antigravitySeatPaths(this.stateRoot, sessionName);
  }

  readSeatState(sessionName: string): AntigravitySeatState | null {
    const { statePath } = this.paths(sessionName);
    if (!this.fsOps.exists(statePath)) return null;
    try {
      return parseAntigravitySeatState(this.fsOps.readFile(statePath));
    } catch {
      return null;
    }
  }

  readLiveConversationId(sessionName: string, expectedGeneration?: string): string | null {
    const state = this.readSeatState(sessionName);
    if (!state || state.exited || !state.conversationId) return null;
    if (expectedGeneration && state.generation && state.generation !== expectedGeneration) return null;
    return state.conversationId;
  }

  private sessionKey(binding: NodeBinding): string {
    return binding.tmuxSession || binding.nodeId;
  }

  private targetOf(binding: NodeBinding): string {
    return binding.tmuxPane || binding.tmuxSession || binding.nodeId;
  }

  async listInstalled(binding: NodeBinding): Promise<InstalledResource[]> {
    const out: InstalledResource[] = [];
    const seatPaths = this.paths(this.sessionKey(binding));
    const agentsMd = nodePath.join(binding.cwd, "AGENTS.md");
    if (this.fsOps.exists(agentsMd)) {
      out.push({ effectiveId: "guidance:AGENTS.md", category: "guidance", installedPath: agentsMd });
    }
    if (this.fsOps.exists(seatPaths.skillsDir) && this.fsOps.readdir) {
      for (const name of this.fsOps.readdir(seatPaths.skillsDir)) {
        const skillFile = nodePath.join(seatPaths.skillsDir, name, "SKILL.md");
        if (this.fsOps.exists(skillFile)) {
          out.push({ effectiveId: name, category: "skill", installedPath: skillFile });
        }
      }
    }
    return out;
  }

  /** Ensure the seat's native Antigravity plugin (plugin.json + hooks.json) is materialized and registered. */
  private ensureSeatPlugin(binding: NodeBinding, mcpServers?: Record<string, unknown>): void {
    const sessionKey = this.sessionKey(binding);
    const seatPaths = this.paths(sessionKey);
    this.fsOps.mkdirp(seatPaths.pluginDir);
    this.fsOps.mkdirp(seatPaths.skillsDir);

    const pluginName = `openrig-seat-${sessionKey.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
    this.fsOps.writeFile(
      seatPaths.pluginManifestPath,
      `${JSON.stringify({ name: pluginName }, null, 2)}\n`,
    );

    const policyKind: "kernel" | "team" | undefined = binding.kernelAuthority
      ? "kernel"
      : binding.teamPermissionDefault && (!binding.launchPosture || binding.launchPosture === "floor")
        ? "team"
        : undefined;

    const hooks = buildAntigravityHooksJson({
      nodeExecutable: this.nodeExecutable,
      activityRelayPath: this.activityRelayPath,
      ...(policyKind && this.fsOps.exists(this.teamPermissionsPath)
        ? { teamPermissionsPath: this.teamPermissionsPath, policyKind }
        : {}),
    });
    this.fsOps.writeFile(seatPaths.hooksPath, `${JSON.stringify(hooks, null, 2)}\n`);

    if (mcpServers && Object.keys(mcpServers).length > 0) {
      this.fsOps.writeFile(
        seatPaths.mcpConfigPath,
        `${JSON.stringify({ mcpServers }, null, 2)}\n`,
      );
    }

    // Antigravity rejects workspace `.agents/plugins.json` paths that escape the workspace root
    // (`customization.go: path ... escapes workspace root`), so materialize the seat plugin inside
    // `<cwd>/.agents/plugins/<pluginName>/` where Antigravity auto-discovers it natively.
    const workspacePluginDir = nodePath.join(binding.cwd, ".agents", "plugins", pluginName);
    if (this.fsOps.copyDir) {
      this.fsOps.copyDir(seatPaths.pluginDir, workspacePluginDir);
    } else {
      this.fsOps.mkdirp(workspacePluginDir);
      this.fsOps.copyFile(seatPaths.pluginManifestPath, nodePath.join(workspacePluginDir, "plugin.json"));
      this.fsOps.copyFile(seatPaths.hooksPath, nodePath.join(workspacePluginDir, "hooks.json"));
      if (this.fsOps.exists(seatPaths.mcpConfigPath)) {
        this.fsOps.copyFile(seatPaths.mcpConfigPath, nodePath.join(workspacePluginDir, "mcp_config.json"));
      }
    }
  }

  async project(plan: ProjectionPlan, binding: NodeBinding): Promise<ProjectionResult> {
    const projected: string[] = [];
    const skipped: string[] = [];
    const failed: Array<{ effectiveId: string; error: string }> = [];
    const warnings: string[] = [];

    const seatPaths = this.paths(this.sessionKey(binding));
    const agentsMd = nodePath.join(binding.cwd, "AGENTS.md");
    const mcpServers: Record<string, unknown> = {};

    for (const entry of plan.entries) {
      const srcPath = entry.absolutePath || entry.sourcePath;
      try {
        if (entry.category === "guidance") {
          if (isPerSeatRoleGuidance(entry.effectiveId, srcPath)) {
            skipped.push(entry.effectiveId);
            const warn = perSeatRoleSkipWarning(entry.effectiveId, agentsMd);
            if (warn) warnings.push(warn);
            continue;
          }
          if (!this.fsOps.exists(srcPath)) {
            failed.push({ effectiveId: entry.effectiveId, error: `Source file not found: ${srcPath}` });
            continue;
          }
          const content = this.fsOps.readFile(srcPath);
          const ok = mergeManagedBlock(this.fsOps, agentsMd, entry.effectiveId, content, { warnings });
          if (ok) projected.push(entry.effectiveId);
          else skipped.push(entry.effectiveId);
        } else if (entry.category === "skill") {
          const skillDir = nodePath.join(seatPaths.skillsDir, entry.effectiveId);
          if (!this.fsOps.exists(srcPath)) {
            failed.push({ effectiveId: entry.effectiveId, error: `Skill source not found: ${srcPath}` });
            continue;
          }
          if (this.fsOps.isDirectory?.(srcPath) && this.fsOps.copyDir) {
            this.fsOps.copyDir(srcPath, skillDir);
          } else {
            this.fsOps.copyFile(srcPath, nodePath.join(skillDir, "SKILL.md"));
          }
          projected.push(entry.effectiveId);
        } else if (entry.category === "runtime_resource" && srcPath.endsWith("mcp.json")) {
          if (this.fsOps.exists(srcPath)) {
            const parsed = JSON.parse(this.fsOps.readFile(srcPath)) as Record<string, unknown>;
            const servers = (parsed.mcpServers ?? parsed) as Record<string, unknown>;
            Object.assign(mcpServers, servers);
            projected.push(entry.effectiveId);
          } else {
            skipped.push(entry.effectiveId);
          }
        } else {
          skipped.push(entry.effectiveId);
        }
      } catch (err) {
        failed.push({ effectiveId: entry.effectiveId, error: (err as Error).message });
      }
    }

    try {
      this.ensureSeatPlugin(binding, mcpServers);
    } catch (err) {
      warnings.push(`Could not materialize Antigravity seat plugin: ${(err as Error).message}`);
    }

    return {
      ...(warnings.length ? { warnings } : {}),
      projected,
      skipped,
      failed,
    };
  }

  async deliverStartup(
    files: ResolvedStartupFile[],
    binding: NodeBinding,
    sendInteractiveText?: (text: string) => Promise<void>,
  ): Promise<StartupDeliveryResult> {
    let delivered = 0;
    const failed: Array<{ path: string; error: string }> = [];
    const warnings: string[] = [];
    const seatPaths = this.paths(this.sessionKey(binding));
    const agentsMd = nodePath.join(binding.cwd, "AGENTS.md");

    for (const file of files) {
      try {
        if (!this.fsOps.exists(file.absolutePath)) {
          failed.push({ path: file.path, error: `Startup file missing: ${file.absolutePath}` });
          continue;
        }
        const content = this.fsOps.readFile(file.absolutePath);
        const hint = file.deliveryHint === "auto"
          ? resolveConcreteHint(file.path, content, file.orientation)
          : file.deliveryHint;

        if (hint === "guidance_merge") {
          const blockId = `startup:${file.path}`;
          mergeManagedBlock(this.fsOps, agentsMd, blockId, content, { warnings });
          delivered++;
        } else if (hint === "skill_install") {
          const name = nodePath.basename(nodePath.dirname(file.path)) || "skill";
          this.fsOps.copyFile(file.absolutePath, nodePath.join(seatPaths.skillsDir, name, "SKILL.md"));
          delivered++;
        } else {
          if (sendInteractiveText) {
            await sendInteractiveText(content);
          } else {
            const target = this.targetOf(binding);
            await this.tmux.sendText(target, content);
            await this.tmux.sendKeys(target, ["Enter"]);
          }
          delivered++;
        }
      } catch (err) {
        failed.push({ path: file.path, error: (err as Error).message });
      }
    }

    return {
      ...(warnings.length ? { warnings } : {}),
      delivered,
      failed,
    };
  }

  async launchHarness(
    binding: NodeBinding,
    opts: {
      name: string;
      resumeToken?: string;
      forkSource?: ForkSource;
      firstInputText?: string;
      resumeType?: string;
      beforeNativeDispatch?: () => boolean;
      inPlace?: boolean;
    },
  ): Promise<HarnessLaunchResult> {
    if (opts.resumeToken && opts.forkSource) {
      return {
        ok: false,
        error: "Antigravity launch cannot specify both resumeToken and forkSource.",
      };
    }
    if (opts.forkSource) {
      return {
        ok: false,
        error: "Antigravity CLI does not yet support non-interactive conversation forking; use fresh launch or resume instead.",
      };
    }

    if (opts.resumeToken) {
      const checked = validateResumeToken("antigravity", opts.resumeToken);
      if (!checked.ok) {
        return { ok: false, error: checked.error };
      }
    }

    this.ensureSeatPlugin(binding);

    const sessionKey = this.sessionKey(binding);
    const seatPaths = this.paths(sessionKey);
    const launchId = randomUUID();
    const pending = buildPendingAntigravitySeatState(launchId, this.now().toISOString(), {
      nodeId: binding.nodeId,
      generation: binding.launchGeneration,
      ...(opts.resumeToken ? { conversationId: opts.resumeToken } : {}),
    });
    this.fsOps.writeFile(seatPaths.statePath, `${JSON.stringify(pending, null, 2)}\n`, 0o600);

    let statusLineScript: string | undefined;
    try { statusLineScript = this.stageStatusLineScript?.(); } catch { statusLineScript = undefined; }
    const launchSettings = buildAntigravityLaunchSettings({
      cwd: binding.cwd,
      nonInterruptive: binding.nonInterruptive,
      resolvedPosture: binding.launchPosture,
      ...(statusLineScript ? { statusLineCommand: [this.nodeExecutable, statusLineScript].map(shellQuote).join(" ") } : {}),
    });
    this.fsOps.writeFile(seatPaths.settingsPath, `${JSON.stringify(launchSettings, null, 2)}\n`, 0o600);

    const sandbox = this.sandboxAvailable();
    const postureArgs = antigravityPostureArgs(process.env, binding.launchPosture, binding.permissionMode, { sandbox });
    const appliedLaunch = observeAntigravityAppliedLaunch(postureArgs);

    const command = buildAntigravityLaunchCommand({
      agyCommand: this.agyCommand,
      settingsPath: seatPaths.settingsPath,
      statePath: seatPaths.statePath,
      launchId,
      model: binding.model,
      effort: binding.effort,
      resumeToken: opts.resumeToken,
      initialPrompt: opts.firstInputText,
      resolvedPosture: binding.launchPosture,
      permissionMode: binding.permissionMode,
      sandbox,
      launchWrapper: binding.launchWrapper,
    });

    if (opts.beforeNativeDispatch && !opts.beforeNativeDispatch()) {
      return { ok: false, error: "Launch cancelled before dispatch.", appliedLaunch };
    }

    const target = this.targetOf(binding);
    const sent = await this.tmux.sendShellCommand(target, command, undefined, { execInScript: true });
    if (!sent.ok) {
      return {
        ok: false,
        error: `Failed to launch Antigravity CLI: ${sent.message || "sendShellCommand failed"}`,
        appliedLaunch,
      };
    }

    // Bounded verification loop: wait for SessionStart sidecar or screen probe.
    let lastEvidence: string | undefined;
    for (let attempt = 0; attempt < this.launchWaitAttempts; attempt++) {
      const state = this.readSeatState(sessionKey);
      if (state && state.launchId === launchId && state.ready && state.conversationId) {
        if (opts.resumeToken && state.conversationId !== opts.resumeToken) {
          return {
            ok: false,
            error: `Antigravity resume mismatch: expected requested conversation but opened a different one.`,
            recovery: "attention_required",
            resumeMismatch: { opened: state.conversationId },
            appliedLaunch,
          };
        }
        return {
          ok: true,
          resumeToken: state.conversationId,
          resumeType: "antigravity_id",
          appliedLaunch,
        };
      }

      const [paneCommand, paneContent] = await Promise.all([
        this.tmux.getPaneCommand(target),
        this.tmux.capturePaneContent(target, 40),
      ]);
      lastEvidence = paneContent ?? undefined;
      const probe = assessAntigravityProbe({
        runtime: "antigravity",
        paneCommand,
        paneContent,
      });

      if (probe.status === "failed") {
        // Wrapper scripts (e.g. with-github-token) briefly report bash before exec'ing agy; wait through startup.
        if (probe.code === "returned_to_shell" && attempt < Math.min(8, this.launchWaitAttempts - 1)) {
          await this.sleep(this.launchWaitIntervalMs);
          continue;
        }
        return {
          ok: false,
          error: probe.detail,
          recovery: "retry_fresh",
          ...(probe.code === "no_conversation_found" ? { missingConversation: true as const } : {}),
          ...(lastEvidence ? { evidence: lastEvidence } : {}),
          appliedLaunch,
        };
      }
      if (probe.status === "attention_required" || isAttentionRequiredReadinessCode(probe.code)) {
        return {
          ok: false,
          error: probe.detail,
          recovery: "attention_required",
          gate: probe.code,
          ...(lastEvidence ? { evidence: lastEvidence } : {}),
          appliedLaunch,
        };
      }
      if (probe.status === "resumed") {
        const token = state?.launchId === launchId && state.conversationId
          ? state.conversationId
          : opts.resumeToken;
        return {
          ok: true,
          ...(token ? { resumeToken: token, resumeType: "antigravity_id" } : {}),
          appliedLaunch,
        };
      }

      if (attempt + 1 < this.launchWaitAttempts) {
        await this.sleep(this.launchWaitIntervalMs);
      }
    }

    // If agy is running and alive after bounded wait, return ok so StartupOrchestrator's waitForReady completes it.
    const finalCmd = await this.tmux.getPaneCommand(target);
    if (finalCmd && /agy|antigravity/i.test(finalCmd)) {
      const state = this.readSeatState(sessionKey);
      const token = state?.launchId === launchId && state.conversationId
        ? state.conversationId
        : opts.resumeToken;
      return {
        ok: true,
        ...(token ? { resumeToken: token, resumeType: "antigravity_id" } : {}),
        appliedLaunch,
      };
    }

    return {
      ok: false,
      error: "Antigravity CLI did not reach a ready state within the launch verification window.",
      recovery: opts.resumeToken ? "attention_required" : "retry_fresh",
      ...(lastEvidence ? { evidence: lastEvidence } : {}),
      appliedLaunch,
    };
  }

  async checkReady(binding: NodeBinding, options?: ReadinessOptions): Promise<ReadinessResult> {
    const sessionKey = this.sessionKey(binding);
    const alive = await this.tmux.hasSession(sessionKey);
    if (!alive) {
      return { ready: false, code: "session_absent", reason: `Session ${sessionKey} is not running.` };
    }

    const target = this.targetOf(binding);
    const [paneCommand, paneContent] = await Promise.all([
      this.tmux.getPaneCommand(target),
      this.tmux.capturePaneContent(target, 40),
    ]);

    const probe = assessAntigravityProbe({
      runtime: "antigravity",
      paneCommand,
      paneContent,
    });

    if (probe.status === "attention_required" || probe.status === "failed") {
      return { ready: false, code: probe.code, reason: probe.detail };
    }

    const state = this.readSeatState(sessionKey);
    if (state?.ready && !state.exited) {
      if (options?.resumeToken && state.conversationId && state.conversationId !== options.resumeToken) {
        return { ready: false, code: "resume_mismatch", reason: "Antigravity conversation ID does not match expected resume token." };
      }
      if (paneCommand && /agy|antigravity/i.test(paneCommand)) {
        return { ready: true };
      }
    }

    if (probe.status === "resumed") {
      return { ready: true };
    }

    return { ready: false, code: probe.code, reason: probe.detail };
  }
}
