// Tests never reach the person's own herdr-core. A suite run once left ~35 test terminals (r00-path-env-rig-worker,
// dev-qa@auto-rig, seat-3253, ...) in the person's live core, where herdr-core kept them and reopened them as shells
// after a reboot. The causes, each pinned here: the settings store's default `terminal.backend` beat a test's
// injected tmux stub, so stubbed daemons launched seats in herdr-core; and nothing gave tests a core of their own.
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HerdrCoreRpcClient, HerdrCoreRpcError, assertNotDefaultCoreInTests, resolveHerdrCoreSocket } from "../src/adapters/herdr-core-rpc.js";
import { createHcRunner } from "../src/domain/terminal/herdr-app-transport.js";
import { createDaemon } from "../src/startup.js";
import { closeComposedDaemon } from "./helpers/close-composed-daemon.js";

const personCore = path.join(
  process.env.XDG_RUNTIME_DIR?.trim() || (typeof process.getuid === "function" ? `/run/user/${process.getuid()}` : os.tmpdir()),
  "herdr-core", "default.sock");

describe("the shared test setup gives every test its own herdr-core", () => {
  it("points hc at a private socket in the fixture home, drops the seat's terminal markers, and records the person's core", () => {
    expect(process.env.HC_SESSION).toBe("openrig-test");
    expect(process.env.HC_SOCKET?.startsWith(process.env.OPENRIG_HOME!)).toBe(true);
    for (const key of ["HC_SCOPE", "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET"]) expect(process.env[key]).toBeUndefined();
    expect(process.env.OPENRIG_TEST_REFUSE_DEFAULT_HC?.split(path.delimiter)).toContain(personCore);
    expect(resolveHerdrCoreSocket().socketPath).toBe(process.env.HC_SOCKET);
  });
});

describe("herdr-core clients refuse the person's core in a test process", () => {
  it("the RPC client rejects before connecting, for calls, subscriptions and server start", async () => {
    const client = new HerdrCoreRpcClient({ socketPath: personCore, session: "default" });
    for (const attempt of [
      () => client.call("terminal.list"),
      () => client.subscribe({}, () => {}),
      () => client.ensureServerRunning(),
    ]) {
      const err = await attempt().then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(HerdrCoreRpcError);
      expect((err as HerdrCoreRpcError).kind).toBe("refused");
    }
  });

  it("the hc runner answers refused without running hc", async () => {
    const hc = createHcRunner({ bin: "/nonexistent/hc-must-not-run", env: { ...process.env, HC_SESSION: "default", HC_SOCKET: personCore } });
    expect(await hc(["ls", "--json"])).toMatchObject({ exit: -1, error: { kind: "refused" } });
  });

  it("refuses only the recorded paths: a test's own private core may be called default.sock too", () => {
    expect(() => assertNotDefaultCoreInTests("/tmp/o-x/or-sd-y/run/herdr-core/default.sock")).not.toThrow();
    expect(() => assertNotDefaultCoreInTests(personCore)).toThrow(/person's herdr-core/);
    expect(() => assertNotDefaultCoreInTests(personCore, {})).not.toThrow();
  });
});

describe("a daemon composed with an injected tmux stub uses it", () => {
  it("whatever the settings store's own default for terminal.backend is", async () => {
    const daemon = await createDaemon({ dbPath: ":memory:", tmuxExec: async () => "", cmuxFactory: async () => { throw Error("fixture: no cmux"); } });
    try {
      expect(daemon.deps.tmuxAdapter.backendKind).toBe("tmux");
    } finally {
      daemon.eventLoopMonitor.stop();
      await closeComposedDaemon(daemon);
    }
  });
});
