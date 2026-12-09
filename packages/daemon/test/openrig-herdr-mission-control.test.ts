import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { composeView } from "../src/domain/terminal/view-composer.js";
import { HerdrAppClientFiles } from "../src/domain/terminal/herdr-app-state.js";
import { HerdrAppProvider } from "../src/domain/terminal/herdr-app-provider.js";
import type { HcRunner, HerdrAppClient } from "../src/domain/terminal/herdr-app-transport.js";
import {
  OPENRIG_MC_LAYOUT,
  OPENRIG_MC_MODS,
  SHIPPED_LAYOUTS_DIR,
  SHIPPED_MODS_DIR,
  installOpenRigMissionControl,
} from "../src/domain/terminal/herdr-app-install.js";

const ASSETS_ROOT = path.resolve(SHIPPED_MODS_DIR, "..");

function collectNodeIds(node: any, out: string[] = []): string[] {
  if (!node || typeof node !== "object") return out;
  if (typeof node.id === "string") out.push(node.id);
  for (const child of node.children ?? []) collectNodeIds(child, out);
  return out;
}

describe("OpenRig herdr-app Mission Control assets", () => {
  it("ships a valid layouts/openrig.json with unique IDs, valid options, and all referenced mods", () => {
    const layoutPath = path.join(SHIPPED_LAYOUTS_DIR, `${OPENRIG_MC_LAYOUT}.json`);
    const tree = JSON.parse(fs.readFileSync(layoutPath, "utf8"));
    expect(tree.id).toBe("openrig-root");
    expect(tree.title).toBe("OpenRig");

    // Unique node IDs
    const ids = collectNodeIds(tree);
    expect(new Set(ids).size).toBe(ids.length);
    const idSet = new Set(ids);

    // Validate root options against herdr-app layout options rules
    expect(tree.options).toBeTruthy();
    for (const [key, opt] of Object.entries<any>(tree.options)) {
      expect(key).toMatch(/^[a-z_][a-z0-9_]*$/);
      expect(key).not.toBe("__proto__");
      expect(typeof opt.label).toBe("string");
      expect(opt.label.length).toBeGreaterThan(0);
      if (opt.kind === "switch") {
        expect(typeof opt.default).toBe("boolean");
      } else if (opt.kind === "choice") {
        expect(Array.isArray(opt.choices)).toBe(true);
        expect(opt.choices.length).toBeGreaterThanOrEqual(2);
        expect(opt.choices.length).toBeLessThanOrEqual(6);
        const vals = opt.choices.map((c: any) => c.value);
        expect(new Set(vals).size).toBe(vals.length);
        expect(vals).toContain(opt.default);
        if (opt.set) {
          for (const [val, patch] of Object.entries<any>(opt.set)) {
            expect(vals).toContain(val);
            for (const targetId of Object.keys(patch)) {
              expect(idSet.has(targetId)).toBe(true);
            }
          }
        }
      } else {
        throw new Error(`Unexpected option kind: ${opt.kind}`);
      }
    }

    // Keys file parses and targets layout:openrig
    const keys = JSON.parse(fs.readFileSync(path.join(ASSETS_ROOT, "keys.openrig.json"), "utf8"));
    expect(keys["layout:openrig"]).toBeTruthy();
    expect(fs.existsSync(path.join(ASSETS_ROOT, "RECIPE.md"))).toBe(true);

    // Vague theme ships with 16 ANSI #rrggbb colors and full UI color overrides
    const vague = JSON.parse(fs.readFileSync(path.join(ASSETS_ROOT, "themes", "vague.json"), "utf8"));
    expect(vague.background).toBe("#141415");
    expect(vague.foreground).toBe("#cdcdcd");
    expect(Array.isArray(vague.ansi) && vague.ansi.length === 16).toBe(true);
    for (const hex of [vague.background, vague.foreground, vague.selection, ...vague.ansi, ...Object.values<string>(vague.colors)]) {
      expect(hex).toMatch(/^#[0-9a-fA-F]{6}$/);
    }
  });

  it("ships syntactically valid ES module JS and valid mod.json for all 11 openrig-* mods", () => {
    for (const name of OPENRIG_MC_MODS) {
      const modDir = path.join(SHIPPED_MODS_DIR, name);
      const manifest = JSON.parse(fs.readFileSync(path.join(modDir, "mod.json"), "utf8"));
      expect(manifest.place).toBe("none");

      const jsFiles = fs.readdirSync(modDir).filter((f) => f.endsWith(".js"));
      expect(jsFiles).toContain("main.js");
      for (const file of jsFiles) {
        const full = path.join(modDir, file);
        const src = fs.readFileSync(full, "utf8");
        // Verify ESM JS syntax via Node's parser (wrap check via --input-type=module)
        execFileSync(process.execPath, ["--check", full], { stdio: "pipe" });
        // Enforce herdr-app mod rules: no setTimeout/setInterval/DOM
        expect(src).not.toMatch(/\bsetTimeout\s*\(/);
        expect(src).not.toMatch(/\bsetInterval\s*\(/);
        expect(src).not.toMatch(/\bdocument\./);
      }
    }

    // Topbar hub must guard checking() and window()?.visible
    const topbarSrc = fs.readFileSync(path.join(SHIPPED_MODS_DIR, "openrig-topbar", "main.js"), "utf8");
    expect(topbarSrc).toContain("checking()");
    expect(topbarSrc).toContain("window()?.visible");
  });

  it("installs, updates, and protects user edits via installOpenRigMissionControl()", async () => {
    const appHome = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-mc-install-"));
    try {
      const first = await installOpenRigMissionControl(appHome);
      expect(first.ok).toBe(true);
      expect(first.mods.installed.length).toBe(OPENRIG_MC_MODS.length);
      expect(first.layout.status).toBe("installed");
      expect(fs.existsSync(path.join(appHome, "layouts", "openrig.json"))).toBe(true);

      // Second run is idempotent
      const second = await installOpenRigMissionControl(appHome);
      expect(second.ok).toBe(true);
      expect(second.mods.unchanged.length).toBe(OPENRIG_MC_MODS.length);
      expect(second.layout.status).toBe("unchanged");

      // User edit to layout or mod is never overwritten
      const layoutDest = path.join(appHome, "layouts", "openrig.json");
      fs.writeFileSync(layoutDest, '{"id":"custom"}\n', "utf8");
      const modDest = path.join(appHome, "mods", "openrig-pulse", "main.js");
      fs.writeFileSync(modDest, "// user customization\n", "utf8");

      const third = await installOpenRigMissionControl(appHome);
      expect(third.ok).toBe(true);
      expect(third.layout.status).toBe("refused");
      expect(third.mods.refused.map((r) => r.name)).toContain("openrig-pulse");
      expect(fs.readFileSync(layoutDest, "utf8")).toBe('{"id":"custom"}\n');
      expect(fs.readFileSync(modDest, "utf8")).toBe("// user customization\n");
    } finally {
      fs.rmSync(appHome, { recursive: true, force: true });
    }
  });
});

describe("Direct herdr-core view composition and fleet-safety rail in HerdrAppProvider", () => {
  it("composes directTerminal for writable herdr-core seats and hc attach --observe for read-only seats", () => {
    const view = composeView(
      "rig:starter",
      [
        {
          seat: "dev-build@starter",
          runtime: "antigravity",
          label: "dev-build · core",
          tmuxSession: "dev-build@starter",
          herdrCoreAddress: "t7",
          host: null,
          readOnly: false,
          alive: true,
        },
        {
          seat: "qa-watch@other",
          runtime: "claude",
          label: "qa-watch · ro",
          tmuxSession: "qa-watch@other",
          herdrCoreAddress: "t9",
          host: null,
          readOnly: true,
          alive: true,
        },
      ],
      { resolveHost: () => null },
    );

    expect(view.opened).toHaveLength(2);
    expect(view.opened[0]!.directTerminal).toBe("t7");
    expect(view.opened[0]!.recoveryCommand).toBe("hc attach 't7'");
    expect(view.opened[1]!.directTerminal).toBeUndefined();
    expect(view.opened[1]!.attachArgv).toEqual(["hc", "attach", "--observe", "t9"]);
  });

  it("mounts direct herdr-core seats without viewer wrappers, never kills them on close, and rebinds on handover", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-direct-provider-"));
    try {
      const appHome = path.join(tmp, "herdr-app");
      const journalDir = path.join(tmp, "journals");
      const viewerCwd = path.join(tmp, "viewers");
      fs.mkdirSync(path.join(appHome, "layouts"), { recursive: true });
      fs.mkdirSync(viewerCwd, { recursive: true });
      fs.writeFileSync(
        path.join(appHome, "layouts", "main.json"),
        JSON.stringify({
          id: "root",
          type: "row",
          children: [{ id: "main", type: "block", content: { tab: "active" } }],
        }),
      );

      const files = new HerdrAppClientFiles(appHome, journalDir);
      const hcCalls: string[][] = [];
      const hc: HcRunner = async (args) => {
        hcCalls.push(args);
        if (args[0] === "get" && args[1] === "--json") {
          return { exit: 0, stdout: JSON.stringify({ state: "live" }), stderr: "", json: { state: "live" } };
        }
        return { exit: 0, stdout: "{}", stderr: "", json: {} };
      };
      const app = {
        async status() {
          // Simulate strip acking the latest written revision automatically.
          const state = await files.load();
          if (state.revision) {
            fs.mkdirSync(path.dirname(files.ackPath), { recursive: true });
            fs.writeFileSync(
              files.ackPath,
              JSON.stringify({ revision: state.revision, terminals: [] }),
            );
          }
          return { kind: "ok" as const, value: { layout: "rig" } };
        },
        async commands() {
          return { kind: "ok" as const, value: [{ name: "layout.select" }, { name: "layout.switch" }] };
        },
        async do() {
          const state = await files.load();
          if (state.revision) {
            fs.mkdirSync(path.dirname(files.ackPath), { recursive: true });
            fs.writeFileSync(
              files.ackPath,
              JSON.stringify({ revision: state.revision, terminals: [] }),
            );
          }
          return { kind: "ok" as const, value: {} };
        },
      } as unknown as HerdrAppClient;

      const provider = new HerdrAppProvider({
        files,
        app,
        hc,
        daemonInstance: "test-inst",
        viewerCwd,
        ackTimeoutMs: 500,
        ensureMods: async () => ({ ok: true }),
      });

      const composed = composeView(
        "rig:starter",
        [
          {
            seat: "dev-build@starter",
            runtime: "antigravity",
            label: "dev-build · core",
            tmuxSession: "dev-build@starter",
            herdrCoreAddress: "t7",
            host: null,
            readOnly: false,
            alive: true,
          },
        ],
        { resolveHost: () => null },
      );

      const opened = await provider.openView(composed);
      expect(opened.ok).toBe(true);
      expect(opened.opened).toEqual(["dev-build@starter"]);
      // No `hc run` viewer wrapper was spawned for the direct herdr-core seat!
      expect(hcCalls.some((c) => c[0] === "run")).toBe(false);

      // Rebind on handover swaps t7 -> t11 in layouts/rig.json
      const rebound = await provider.rebindDirectTerminal("dev-build@starter", "t7", "t11");
      expect(rebound).toBe(true);
      const rigJson = fs.readFileSync(files.rigPath, "utf8");
      expect(rigJson).toContain('"terminal": "t11"');

      // Closing the view removes it from layouts/rig.json and NEVER calls `hc kill` on the seat!
      const closed = await provider.closeView(opened.space!.id);
      expect(closed.ok).toBe(true);
      expect(hcCalls.some((c) => c[0] === "kill")).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
