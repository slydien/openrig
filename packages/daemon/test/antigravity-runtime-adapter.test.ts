import { saveAntigravityConversation } from "../src/adapters/antigravity-resume.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { AntigravityRuntimeAdapter, type AntigravityTerminalOps } from "../src/adapters/antigravity-runtime-adapter.js";
import { AntigravityResumeAdapter } from "../src/adapters/antigravity-resume.js";
import {
  antigravitySeatPaths,
  buildAntigravityArgv,
  buildAntigravityHooksJson,
  buildAntigravityLaunchCommand,
  buildAntigravityLaunchSettings,
  parseAntigravitySeatState,
} from "../src/adapters/antigravity-seat-protocol.js";
import { antigravityPostureArgs } from "../src/adapters/yolo-mode.js";
import { BUILT_IN_RUNTIMES, normalizeRuntimeAlias } from "../src/domain/built-in-runtimes.js";
import { assessAntigravityProbe, buildNativeResumeCommand } from "../src/domain/native-resume-probe.js";
import { resumeTypeForRuntime, validateResumeToken } from "../src/domain/resume-token-validation.js";
import { runtimeRungInventory } from "../src/domain/activity-taxonomy.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";

const require = createRequire(import.meta.url);
const activityRelay = require("../assets/antigravity-activity-relay.cjs") as {
  normalizeHookEvent: (p: Record<string, unknown>) => { hookEvent: string; subtype: string | null } | null;
  buildOpenRigPayload: (p: Record<string, unknown>, env?: NodeJS.ProcessEnv, now?: () => Date) => Record<string, unknown> | null;
  writeSeatSidecar: (p: Record<string, unknown>, env: NodeJS.ProcessEnv, nowIso: string) => void;
};
const teamPermissions = require("../assets/antigravity-team-permissions.cjs") as {
  evaluateAntigravityCommand: (kind: "kernel" | "team", payload: Record<string, unknown>) => { decision: string; reason?: string };
};

describe("Antigravity CLI runtime support", () => {
  let tmpDir: string;
  let cwdDir: string;
  let stateRoot: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-agy-test-"));
    cwdDir = path.join(tmpDir, "workspace");
    stateRoot = path.join(tmpDir, "state");
    fs.mkdirSync(cwdDir, { recursive: true });
    fs.mkdirSync(stateRoot, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeBinding(overrides: Partial<NodeBinding> = {}): NodeBinding {
    return {
      id: "b-agy-1",
      nodeId: "node-agy-1",
      attachmentType: "tmux",
      tmuxSession: "dev-build@starter",
      tmuxWindow: null,
      tmuxPane: "%42",
      cmuxWorkspace: null,
      cmuxSurface: null,
      updatedAt: "2026-12-09T00:00:00.000Z",
      cwd: cwdDir,
      launchGeneration: "gen-1",
      ...overrides,
    };
  }

  it("registers canonical 'antigravity' runtime and resolves 'agy' alias", () => {
    expect(BUILT_IN_RUNTIMES.has("antigravity")).toBe(true);
    expect(normalizeRuntimeAlias("agy")).toBe("antigravity");
    expect(normalizeRuntimeAlias("AGY")).toBe("antigravity");
    expect(normalizeRuntimeAlias("antigravity")).toBe("antigravity");
    expect(normalizeRuntimeAlias("claude-code")).toBe("claude-code");
  });

  it("maps launch postures cleanly across floor, auto, full_bypass, and explicit modes", () => {
    expect(antigravityPostureArgs({}, "floor")).toEqual(["--mode", "accept-edits", "--sandbox"]);
    expect(antigravityPostureArgs({}, "auto")).toEqual(["--mode", "auto", "--sandbox"]);
    expect(antigravityPostureArgs({}, "full_bypass")).toEqual(["--dangerously-skip-permissions"]);
    expect(antigravityPostureArgs({ OPENRIG_YOLO: "1" }, undefined)).toEqual(["--dangerously-skip-permissions"]);
    expect(antigravityPostureArgs({}, "floor", "plan", { sandbox: false })).toEqual(["--mode", "plan"]);
    expect(() => antigravityPostureArgs({}, "floor", "invalid-mode")).toThrow();
  });

  it("builds session-only settings with altScreenMode: never and builds launch argv", () => {
    const settings = buildAntigravityLaunchSettings({ cwd: cwdDir, resolvedPosture: "auto" });
    expect(settings.altScreenMode).toBe("never");
    expect(settings.showTips).toBe(false);
    expect(settings.showFeedbackSurvey).toBe(false);
    expect(settings.trustedWorkspaces).toEqual([cwdDir]);
    expect(settings.artifactReviewPolicy).toBeUndefined();

    const bypassSettings = buildAntigravityLaunchSettings({ cwd: cwdDir, resolvedPosture: "full_bypass" });
    expect(bypassSettings.artifactReviewPolicy).toBe("always-proceed");

    const argv = buildAntigravityArgv({
      settingsPath: "/tmp/s.json",
      statePath: "/tmp/state.json",
      launchId: "l-1",
      model: "gemini-3.6-pro",
      effort: "high",
      resumeToken: "conv-1234",
      resolvedPosture: "auto",
    });
    expect(argv).toEqual([
      "agy", "--mode", "auto", "--sandbox",
      "--settings", "/tmp/s.json",
      "--model", "gemini-3.6-pro",
      "--effort", "high",
      "--conversation", "conv-1234",
    ]);

    const cmd = buildAntigravityLaunchCommand({
      settingsPath: "/tmp/s.json",
      statePath: "/tmp/state.json",
      launchId: "l-1",
      resolvedPosture: "floor",
    });
    expect(cmd).toContain("OPENRIG_RUNTIME=antigravity");
    expect(cmd).toContain("OPENRIG_ANTIGRAVITY_STATE_FILE=");
    expect(cmd).toContain("OPENRIG_ANTIGRAVITY_LAUNCH_ID=");
  });

  it("validates resume tokens, builds resume commands, and exposes authoritative hook taxonomy", () => {
    expect(resumeTypeForRuntime("antigravity")).toBe("antigravity_id");
    expect(validateResumeToken("antigravity", "ec33ebf9-0cba-4100-8142-c61503f6c587")).toEqual({
      ok: true,
      resumeType: "antigravity_id",
      token: "ec33ebf9-0cba-4100-8142-c61503f6c587",
    });
    expect(buildNativeResumeCommand("antigravity", "conv-abc")).toBe("agy --conversation 'conv-abc'");

    const inv = runtimeRungInventory("antigravity");
    expect(inv.runtime).toBe("antigravity");
    expect(inv.rungs.find((r) => r.rung === "lifecycle-hooks")?.durableBoundaries).toBe(true);
  });

  it("normalizes Antigravity hook events and writes seat sidecar on SessionStart", () => {
    expect(activityRelay.normalizeHookEvent({ hookEventName: "SessionStart" })).toEqual({
      hookEvent: "SessionStart",
      subtype: null,
    });
    expect(activityRelay.normalizeHookEvent({ hookEventName: "Stop", fullyIdle: false })).toEqual({
      hookEvent: "PostToolUse",
      subtype: "background_tasks_active",
    });
    expect(activityRelay.normalizeHookEvent({ hookEventName: "Stop", fullyIdle: true, terminationReason: "NO_TOOL_CALL" })).toEqual({
      hookEvent: "Stop",
      subtype: "NO_TOOL_CALL",
    });

    const stateFile = path.join(stateRoot, "sidecar.json");
    activityRelay.writeSeatSidecar(
      {
        hookEventName: "SessionStart",
        conversationId: "conv-uuid-999",
        transcriptPath: "/tmp/transcript.jsonl",
        modelName: "gemini-3.6-pro",
      },
      {
        OPENRIG_ANTIGRAVITY_STATE_FILE: stateFile,
        OPENRIG_ANTIGRAVITY_LAUNCH_ID: "launch-77",
        OPENRIG_NODE_ID: "node-1",
        OPENRIG_OCCUPANT_GENERATION: "gen-1",
      },
      "2026-12-09T04:00:00.000Z",
    );
    const parsed = parseAntigravitySeatState(fs.readFileSync(stateFile, "utf8"));
    expect(parsed?.ready).toBe(true);
    expect(parsed?.conversationId).toBe("conv-uuid-999");
    expect(parsed?.launchId).toBe("launch-77");
    expect(parsed?.modelName).toBe("gemini-3.6-pro");
  });

  it("enforces kernel and team PreToolUse guardrails for run_command", () => {
    expect(
      teamPermissions.evaluateAntigravityCommand("team", {
        toolCall: { name: "run_command", args: { CommandLine: "rig down my-rig" } },
      }).decision,
    ).toBe("ask");
    expect(
      teamPermissions.evaluateAntigravityCommand("team", {
        toolCall: { name: "run_command", args: { CommandLine: "rig ps --json" } },
      }).decision,
    ).toBe("auto_approve");
    expect(
      teamPermissions.evaluateAntigravityCommand("team", {
        toolCall: { name: "run_command", args: { CommandLine: "rig down --help" } },
      }).decision,
    ).toBe("auto_approve");
    expect(
      teamPermissions.evaluateAntigravityCommand("team", {
        toolCall: { name: "read_file", args: { Path: "/tmp/a.txt" } },
      }).decision,
    ).toBe("allow");
  });

  it("projects guidance to AGENTS.md and materializes a per-seat Antigravity plugin", async () => {
    const guidanceFile = path.join(tmpDir, "culture.md");
    const skillFile = path.join(tmpDir, "SKILL.md");
    const dirSkillRoot = path.join(tmpDir, "shared");
    const dirSkill = path.join(dirSkillRoot, "skills", "agent-browser");
    fs.mkdirSync(path.join(dirSkill, "scripts"), { recursive: true });
    fs.writeFileSync(guidanceFile, "Always write tests.");
    fs.writeFileSync(skillFile, "# SKILL\nUse rig queue.");
    fs.writeFileSync(path.join(dirSkill, "SKILL.md"), "# Browser Skill");
    fs.writeFileSync(path.join(dirSkill, "scripts", "helper.sh"), "#!/bin/sh\necho ok\n");

    const tmuxStub: AntigravityTerminalOps = {
      hasSession: async () => true,
      getPaneCommand: async () => "agy",
      capturePaneContent: async () => "❯ ",
      sendShellCommand: async () => ({ ok: true, output: "" }),
      sendText: async () => ({ ok: true, output: "" }),
      sendKeys: async () => ({ ok: true, output: "" }),
    };

    const adapter = new AntigravityRuntimeAdapter({ tmux: tmuxStub, stateRoot });
    const binding = makeBinding({ teamPermissionDefault: true });
    const res = await adapter.project(
      {
        entries: [
          { effectiveId: "culture", category: "guidance", sourcePath: guidanceFile, targetPath: "AGENTS.md", merge: true },
          { effectiveId: "queue-handoff", category: "skill", sourcePath: skillFile, targetPath: "skills/queue-handoff/SKILL.md", merge: false },
          { effectiveId: "agent-browser", category: "skill", sourcePath: dirSkillRoot, absolutePath: dirSkill, targetPath: "skills/agent-browser", merge: false },
        ],
      } as unknown as Parameters<AntigravityRuntimeAdapter["project"]>[0],
      binding,
    );

    expect(res.failed).toEqual([]);
    expect(res.projected).toEqual(["culture", "queue-handoff", "agent-browser"]);
    expect(fs.readFileSync(path.join(cwdDir, "AGENTS.md"), "utf8")).toContain("Always write tests.");

    const seatPaths = antigravitySeatPaths(stateRoot, binding.tmuxSession);
    expect(fs.existsSync(seatPaths.pluginManifestPath)).toBe(true);
    expect(fs.existsSync(seatPaths.hooksPath)).toBe(true);
    expect(fs.existsSync(path.join(seatPaths.skillsDir, "queue-handoff", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(seatPaths.skillsDir, "agent-browser", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(seatPaths.skillsDir, "agent-browser", "scripts", "helper.sh"))).toBe(true);

    const wsPluginDir = path.join(cwdDir, ".agents", "plugins", `openrig-seat-${binding.tmuxSession.replace(/[^a-zA-Z0-9_-]/g, "-")}`);
    expect(fs.existsSync(path.join(wsPluginDir, "plugin.json"))).toBe(true);
    expect(fs.existsSync(path.join(wsPluginDir, "hooks.json"))).toBe(true);
    expect(fs.existsSync(path.join(wsPluginDir, "skills", "agent-browser", "SKILL.md"))).toBe(true);

    const hooks = JSON.parse(fs.readFileSync(seatPaths.hooksPath, "utf8"));
    expect(hooks["openrig-activity"]).toBeDefined();
    expect(hooks["openrig-activity"].SessionStart[0]).toMatchObject({ type: "command" });
    expect(hooks["openrig-activity"].Stop[0]).toMatchObject({ type: "command" });
    expect(hooks["openrig-activity"].PreToolUse[0]).toMatchObject({ matcher: "*" });
    expect(hooks["openrig-permissions"]).toBeDefined();
    expect(buildAntigravityHooksJson({ nodeExecutable: "node", activityRelayPath: "/x.cjs" })["openrig-activity"]).toBeDefined();
  });

  it("launches, captures conversationId from SessionStart sidecar, refuses fork, and resumes honestly", async () => {
    let sentCommand = "";
    const binding = makeBinding({ launchPosture: "auto", model: "gemini-3.6-pro", effort: "high" });
    const seatPaths = antigravitySeatPaths(stateRoot, binding.tmuxSession);

    const tmuxStub: AntigravityTerminalOps = {
      hasSession: async () => true,
      getPaneCommand: async () => "agy",
      capturePaneContent: async () => "Antigravity CLI · auto mode\n❯ ",
      sendShellCommand: async (_target, command) => {
        sentCommand = command;
        // Simulate SessionStart hook writing sidecar with conversationId.
        const pending = parseAntigravitySeatState(fs.readFileSync(seatPaths.statePath, "utf8"))!;
        fs.writeFileSync(
          seatPaths.statePath,
          JSON.stringify({
            ...pending,
            ready: true,
            conversationId: "ec33ebf9-0cba-4100-8142-c61503f6c587",
            updatedAt: new Date().toISOString(),
          }),
        );
        return { ok: true, output: "" };
      },
      sendText: async () => ({ ok: true, output: "" }),
      sendKeys: async () => ({ ok: true, output: "" }),
    };

    const adapter = new AntigravityRuntimeAdapter({
      tmux: tmuxStub,
      stateRoot,
      sleep: async () => {},
      launchWaitAttempts: 3,
    });

    const forkRes = await adapter.launchHarness(binding, {
      name: "dev-build",
      forkSource: { kind: "native_id", value: "parent-1" },
    });
    expect(forkRes.ok).toBe(false);

    const freshRes = await adapter.launchHarness(binding, { name: "dev-build" });
    expect(freshRes.ok).toBe(true);
    if (freshRes.ok) {
      expect(freshRes.resumeToken).toBe("ec33ebf9-0cba-4100-8142-c61503f6c587");
      expect(freshRes.resumeType).toBe("antigravity_id");
    }
    expect(sentCommand).toContain("--mode");
    expect(sentCommand).toContain("auto");
    expect(sentCommand).not.toContain("--sandbox");

    const ready = await adapter.checkReady(binding, { resumeToken: "ec33ebf9-0cba-4100-8142-c61503f6c587" });
    expect(ready.ready).toBe(true);

    // Resume adapter test
    const resumeAdapter = new AntigravityResumeAdapter(adapter);
    expect(resumeAdapter.canResume("antigravity_id", "ec33ebf9-0cba-4100-8142-c61503f6c587")).toBe(true);
    const resumed = await resumeAdapter.resume(
      binding.tmuxSession,
      "antigravity_id",
      "ec33ebf9-0cba-4100-8142-c61503f6c587",
      cwdDir,
      "gemini-3.6-pro",
      "auto",
      "high",
    );
    expect(resumed.ok).toBe(true);
    expect(sentCommand).toContain("--conversation");
    expect(sentCommand).toContain("ec33ebf9-0cba-4100-8142-c61503f6c587");
  });

  it("sets the seat's status line to OpenRig's script only when the script is staged", async () => {
    expect(buildAntigravityLaunchSettings({ cwd: cwdDir }).statusLine).toBeUndefined();
    expect(buildAntigravityLaunchSettings({ cwd: cwdDir, statusLineCommand: "node /x/s.cjs" }).statusLine)
      .toEqual({ type: "command", command: "node /x/s.cjs" });

    const binding = makeBinding();
    const seatPaths = antigravitySeatPaths(stateRoot, binding.tmuxSession);
    const tmuxStub: AntigravityTerminalOps = {
      hasSession: async () => true,
      getPaneCommand: async () => "agy",
      capturePaneContent: async () => "Antigravity CLI · auto mode\n❯ ",
      sendShellCommand: async () => {
        const pending = parseAntigravitySeatState(fs.readFileSync(seatPaths.statePath, "utf8"))!;
        fs.writeFileSync(seatPaths.statePath, JSON.stringify({ ...pending, ready: true, conversationId: "c-1", updatedAt: new Date().toISOString() }));
        return { ok: true, output: "" };
      },
      sendText: async () => ({ ok: true, output: "" }),
      sendKeys: async () => ({ ok: true, output: "" }),
    };
    const launchWith = async (stageStatusLineScript?: () => string | undefined) => {
      const adapter = new AntigravityRuntimeAdapter({
        tmux: tmuxStub, stateRoot, sleep: async () => {}, launchWaitAttempts: 3,
        nodeExecutable: "/opt/node dir/node", stageStatusLineScript,
      });
      const res = await adapter.launchHarness(binding, { name: "dev-build" });
      expect(res.ok).toBe(true);
      return JSON.parse(fs.readFileSync(seatPaths.settingsPath, "utf8")) as Record<string, unknown>;
    };

    expect((await launchWith(() => "/state/collector.cjs")).statusLine)
      .toEqual({ type: "command", command: "'/opt/node dir/node' '/state/collector.cjs'" });
    expect((await launchWith(() => undefined)).statusLine).toBeUndefined();
    expect((await launchWith(() => { throw new Error("no state dir"); })).statusLine).toBeUndefined();
    expect((await launchWith()).statusLine).toBeUndefined();
  });

  it("classifies Antigravity readiness gates accurately", () => {
    expect(assessAntigravityProbe({ runtime: "antigravity", paneCommand: "agy", paneContent: "Conversation not found" }).code)
      .toBe("no_conversation_found");
    expect(assessAntigravityProbe({ runtime: "antigravity", paneCommand: "agy", paneContent: "Please sign in to continue" }).status)
      .toBe("attention_required");
    expect(assessAntigravityProbe({ runtime: "antigravity", paneCommand: "agy", paneContent: "Trust this workspace?" }).code)
      .toBe("trust_gate");
    expect(assessAntigravityProbe({ runtime: "antigravity", paneCommand: "bash", paneContent: "$ " }).code)
      .toBe("returned_to_shell");
    expect(assessAntigravityProbe({ runtime: "antigravity", paneCommand: "agy", paneContent: "❯ " }).status)
      .toBe("resumed");
  });
});

describe("saveAntigravityConversation", () => {
  it("saves the conversation agy names after its launch, once, and only for an Antigravity seat with a valid id", () => {
    const saved: string[] = [];
    const sessions = (runtime: string) => ({
      findResumeContextByName: () => ({ sessionId: "s1", nodeId: "n1", rigId: "r1", runtime, currentProvenance: null }),
      resumeTokenMatches: (_id: string, _type: string, token: string) => saved.includes(token),
      updateResumeToken: (_id: string, type: string, token: string) => { expect(type).toBe("antigravity_id"); saved.push(token); return true; },
    });
    const names = (id: string | null) => ({ readLiveConversationId: () => id });
    const id = "f324d26d-e518-490b-ad04-a21bf4ab5a21";
    saveAntigravityConversation(sessions("antigravity"), names(null), "dev@app");
    saveAntigravityConversation(sessions("antigravity"), names("not an id; rm"), "dev@app");
    saveAntigravityConversation(sessions("claude-code"), names(id), "dev@app");
    expect(saved).toEqual([]);
    saveAntigravityConversation(sessions("antigravity"), names(id), "dev@app");
    saveAntigravityConversation(sessions("antigravity"), names(id), "dev@app");
    expect(saved).toEqual([id]);
  });
});
