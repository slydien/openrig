import { describe, expect, it } from "vitest";
import { buildWakeCommand } from "../src/ask-wake.js";

describe("Antigravity CLI ask-wake command resolution", () => {
  it("builds agy -p --conversation <token> --disable-slash-commands for antigravity runtime", () => {
    const cmd = buildWakeCommand("antigravity", "conv-1234-uuid", "Continue with tests");
    expect(cmd.cmd).toBe("agy");
    expect(cmd.args).toContain("-p");
    expect(cmd.args).toContain("--conversation");
    expect(cmd.args).toContain("conv-1234-uuid");
    expect(cmd.args).toContain("--disable-slash-commands");
    expect(cmd.args.some((a) => a.includes("Continue with tests"))).toBe(true);
  });
});
