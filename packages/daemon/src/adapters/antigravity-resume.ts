// Antigravity CLI seat resume adapter for legacy (non-pod-aware) restore paths.

import type { ResumeResult } from "./claude-resume.js";
import type { AntigravityRuntimeAdapter } from "./antigravity-runtime-adapter.js";
import type { NodeBinding } from "../domain/runtime-adapter.js";

export { type ResumeResult };

export class AntigravityResumeAdapter {
  constructor(private readonly adapter: AntigravityRuntimeAdapter) {}

  canResume(resumeType: string | null, resumeToken: string | null): boolean {
    return resumeType === "antigravity_id" && !!resumeToken?.trim();
  }

  async resume(
    tmuxSessionName: string,
    resumeType: string | null,
    resumeToken: string | null,
    cwd: string,
    model?: string | null,
    resolvedPosture?: "floor" | "full_bypass" | "auto",
    effort?: string | null,
    launchWrapper?: readonly string[],
  ): Promise<ResumeResult> {
    if (!this.canResume(resumeType, resumeToken)) {
      return { ok: false, code: "no_resume", message: "Antigravity resume not available" };
    }

    const binding: NodeBinding = {
      id: `resume-${tmuxSessionName}`,
      nodeId: tmuxSessionName,
      attachmentType: "tmux",
      tmuxSession: tmuxSessionName,
      tmuxWindow: null,
      tmuxPane: "",
      cmuxWorkspace: null,
      cmuxSurface: null,
      updatedAt: new Date().toISOString(),
      cwd,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(resolvedPosture ? { launchPosture: resolvedPosture } : {}),
      ...(launchWrapper?.length ? { launchWrapper } : {}),
    };

    const result = await this.adapter.launchHarness(binding, {
      name: tmuxSessionName,
      resumeToken: resumeToken!,
    });

    if (!result.ok) {
      return {
        ok: false,
        code: result.recovery === "retry_fresh"
          ? "retry_fresh"
          : result.recovery === "attention_required"
            ? "attention_required"
            : "resume_failed",
        message: result.error,
        ...(result.evidence ? { evidence: result.evidence } : {}),
      };
    }

    return {
      ok: true,
      ...(result.appliedLaunch ? { appliedLaunch: result.appliedLaunch } : {}),
      ...(result.warnings ? { warnings: result.warnings } : {}),
    };
  }
}
