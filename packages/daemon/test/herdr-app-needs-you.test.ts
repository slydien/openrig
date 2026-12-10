// How the Herdr app reads the person's open items and answers them: the top bar's bridge maps the daemon's view rows,
// attention items and parked diagnosis to the fields the mods show, and the inbox's Reply sends a real Mission Control
// action. Taken from the mods' own source.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MISSION_CONTROL_VERBS } from "../src/domain/mission-control/mission-control-action-log.js";

const MODS = join(import.meta.dirname, "..", "assets", "herdr-app", "mods");
const fn = (src: string, name: string) => {
  const start = src.indexOf(`export function ${name}(`);
  return src.slice(start, src.indexOf("\n}\n", start) + 2).replace(/^export /, "");
};
const BRIDGE = readFileSync(join(MODS, "openrig-topbar", "bridge.js"), "utf8");
const { fromViewRow, fromAttention, parkedSeats } = new Function(
  `const SEAT_ADDRESS = /^[^@\\s]+@[^@\\s]+$/; ${fn(BRIDGE, "fromViewRow")} ${fn(BRIDGE, "fromAttention")} ${fn(BRIDGE, "parkedSeats")}
   return { fromViewRow, fromAttention, parkedSeats };`,
)();
const INBOX = readFileSync(join(MODS, "openrig-inbox", "main.js"), "utf8");
const consts = (src: string, ...names: string[]) => names.map((n) => src.match(new RegExp(`^const ${n} = .*$`, "m"))![0]).join("\n");
const { replyPlan, approveAction } = new Function(
  `${consts(INBOX, "PERSON", "PERSON_ADDRESS", "TYPED_GATE", "SEAT_ADDRESS")} ${fn(INBOX, "replyPlan")} ${fn(INBOX, "approveAction")}
   return { replyPlan, approveAction };`,
)();

describe("bridge: the person's items in the fields the mods read", () => {
  it("titles a Mission Control view row by its summary and names its seat", () => {
    const row = fromViewRow({ qitemId: "qitem-1", qitemSummary: "Approve the plan", nextAction: "approve", rawSourceRef: "orch-lead@factory", state: "pending" });
    expect(row).toMatchObject({ id: "qitem-1", title: "Approve the plan", detail: "approve", seat: "orch-lead@factory", state: "pending" });
    expect(fromViewRow({ qitemId: "q", rawSourceRef: "mission-x" }).seat).toBe("");
  });

  it("titles an attention item by its summary and names the seat that asked", () => {
    expect(fromAttention({ id: "qitem-2", summary: "Which cluster?", asker: "dev-build@factory" }))
      .toMatchObject({ id: "qitem-2", title: "Which cluster?", seat: "dev-build@factory" });
  });

  it("lists the seats a rig's parked diagnosis reports parked", () => {
    const json = { ok: true, rig: { parked: true, seats: [
      { sessionName: "dev-build@factory", parked: true, reason: "waiting on review" },
      { sessionName: "orch-advisor@factory", parked: false, reason: "clean" },
      { sessionName: "dev-qa@factory", parked: "indeterminate", reason: "can't tell" },
    ] } };
    expect(parkedSeats(json)).toEqual([{ seat: "dev-build@factory", reason: "waiting on review" }]);
    expect(parkedSeats({ ok: false, code: "rig_scope_unresolvable" })).toEqual([]);
  });
});

describe("inbox Reply reaches someone", () => {
  it("answers an ask with the verb and actor it offers, words as the decision", () => {
    const p = replyPlan({ id: "qitem-3", answer: { verb: "answer", actorSession: "lydien@human" } }, "Use cluster B", null);
    expect(p).toEqual({ action: { verb: "answer", qitemId: "qitem-3", actorSession: "lydien@human", decision: "Use cluster B" }, send: null });
  });

  it("resolves a row parked on the person or a typed gate, read from the queue row (view rows carry no blockedOn)", () => {
    const item = { qitemId: "qitem-4", seat: "dev-build@factory", state: "active" };
    expect(replyPlan(item, "go", { state: "blocked", blockedOn: "human@host" }).action)
      .toEqual({ verb: "resolve", qitemId: "qitem-4", actorSession: "human@host", decision: "go" });
    expect(replyPlan(item, "go", { state: "blocked", blockedOn: "external:vendor-ticket" }).action.verb).toBe("resolve");
    // An attention item that offers resolve itself needs no queue row.
    expect(replyPlan({ id: "qitem-4", answer: { verb: "resolve" } }, "go", null).action.verb).toBe("resolve");
  });

  it("otherwise sends the words to the seat that asked and keeps them on the row as a note", () => {
    const item = { qitemId: "qitem-5", seat: "dev-build@factory" };
    // Blocked on another row: resolve would be refused, so it's a message to the seat.
    expect(replyPlan(item, "use B", { state: "blocked", blockedOn: "qitem-9", sourceSession: "dev-build@factory" })).toEqual({
      action: { verb: "annotate", qitemId: "qitem-5", actorSession: "human@host", annotation: "use B" },
      send: { session: "dev-build@factory", text: "Reply from the person on qitem-5: use B", actorSession: "human@host" },
    });
    // The seat can come from the queue row's source.
    expect(replyPlan({ qitemId: "qitem-5" }, "x", { state: "pending", sourceSession: "orch-lead@factory" }).send.session).toBe("orch-lead@factory");
  });

  it("sends nothing it can't deliver: no row, no words, or no seat to reach", () => {
    expect(replyPlan({ id: "ask-7", seat: "a@b" }, "x", null)).toBeNull();
    expect(replyPlan({ qitemId: "q", seat: "a@b" }, "", null)).toBeNull();
    expect(replyPlan({ qitemId: "q", seat: "mission-x" }, "x", null)).toBeNull();
    expect(replyPlan({ qitemId: "q", seat: "human@host" }, "x", null)).toBeNull();
  });

  it("uses only verbs the daemon knows", () => {
    for (const p of [
      replyPlan({ qitemId: "q", answer: { verb: "answer" } }, "x", null),
      replyPlan({ qitemId: "q" }, "x", { state: "blocked", blockedOn: "human@kernel" }),
      replyPlan({ qitemId: "q", seat: "a@b" }, "x", null),
    ]) expect(MISSION_CONTROL_VERBS).toContain(p.action.verb);
  });
});

describe("inbox Approve and Deny", () => {
  it("appear only on items the daemon offers one-tap approval on, and send its approve or deny verb", () => {
    const item = { id: "qitem-6", answer: { verb: "approve", actorSession: "lydien@human" } };
    expect(approveAction(item, "allow")).toEqual({ verb: "approve", qitemId: "qitem-6", actorSession: "lydien@human" });
    expect(approveAction(item, "deny")).toEqual({ verb: "deny", qitemId: "qitem-6", actorSession: "lydien@human" });
    expect(approveAction({ id: "qitem-7", answer: { verb: "answer" } }, "allow")).toBeNull();
    expect(approveAction({ id: "qitem-8" }, "allow")).toBeNull();
  });
});
