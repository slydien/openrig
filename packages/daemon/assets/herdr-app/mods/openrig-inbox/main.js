// OpenRig Needs You Inbox: native triage for permission prompts, structured
// operator questions, and escalations.
import { View, div } from "gpui-kit";
import { Input, InputState, h_flex, v_flex } from "gpui-base";
import { checking, exec, nextCommand, notify, panes, run, setShared, shared, spaces, theme } from "herdr";

async function daemonPost(path, body) {
  const conn = shared("openrig.conn") || { baseUrl: "http://127.0.0.1:7433", token: null, machine: null };
  const url = `${String(conn.baseUrl || "http://127.0.0.1:7433").replace(/\/+$/, "")}${path}`;
  const headers = { Accept: "application/json", "Content-Type": "application/json" };
  if (conn.token) headers["Authorization"] = `Bearer ${conn.token}`;
  const raw = JSON.stringify(body ?? {});
  if (conn.machine) {
    const args = ["-sS", "--max-time", "12", "-X", "POST", "-w", "\n%{http_code}", "--data-raw", raw];
    for (const [k, v] of Object.entries(headers)) args.push("-H", `${k}: ${v}`);
    args.push(url);
    const r = await exec("curl", args, { on: conn.machine, timeout: 15000 });
    if (r.code !== 0) {
      return { ok: false, error: (r.stderr || r.stdout || `curl exit ${r.code}`).trim() };
    }
    const idx = r.stdout.lastIndexOf("\n");
    const status = idx >= 0 ? Number(r.stdout.slice(idx + 1).trim()) : 200;
    const payload = idx >= 0 ? r.stdout.slice(0, idx) : r.stdout;
    let json = null;
    try { json = payload ? JSON.parse(payload) : null; } catch { /* non-json */ }
    if (status >= 200 && status < 300) return { ok: true, error: null };
    return { ok: false, error: String(json?.error || json?.message || payload || `HTTP ${status}`).trim() };
  }
  const resp = await fetch(url, { method: "POST", headers, body: raw });
  const text = await resp.text();
  if (resp.ok) return { ok: true, error: null };
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-json */ }
  return { ok: false, error: String(json?.error || json?.message || text || `HTTP ${resp.status}`).trim() };
}

// The person, as the app can honestly name them: the daemon's own unattributed-person actor (the web UI records the
// same). The app has no seat identity, so the daemon records it as claimed, never as proven.
const PERSON = "human@host";

// What blocks a row such that the person's words resolve it (the daemon's resolve verb): a person's address or a typed
// gate. Registered person addresses outside these shapes aren't known here; the daemon refuses resolve on those.
const PERSON_ADDRESS = /^(human(?:-[A-Za-z0-9._-]+)?@(kernel|host)|[A-Za-z0-9._:-]+@external)$/;
const TYPED_GATE = /^(external|fold|auth):\S/;
const SEAT_ADDRESS = /^[^@\s]+@[^@\s]+$/;

// How a typed reply reaches someone. `row` is the item's queue row from the top bar's snapshot (it carries blockedOn;
// Mission Control view rows don't). In order:
// - the item offers an answer (attention item with answer.verb "answer"): the daemon's answer verb, words as decision;
// - the row is parked on the person or a typed gate: resolve, words as decision (it goes back to the seat);
// - otherwise the words go to the seat that asked, as a message from the person (transport send), and are also kept
//   on the row as an audit note (annotate). Without a seat to send to there's no reply to send: null.
// Returns { action, send } (either may be null) or null.
export function replyPlan(item, text, row) {
  const qitemId = item?.qitemId || (String(item?.id || "").startsWith("qitem-") ? item.id : null)
    || (Array.isArray(item?.about) ? item.about[0] : null);
  if (!qitemId || !text) return null;
  const actorSession = item?.answer?.actorSession || PERSON;
  if (item?.answer?.verb === "answer") return { action: { verb: "answer", qitemId, actorSession, decision: text }, send: null };
  const blockedOn = String(row?.blockedOn || item?.blockedOn || "");
  if (item?.answer?.verb === "resolve"
    || ((row?.state || item?.state) === "blocked" && (PERSON_ADDRESS.test(blockedOn) || TYPED_GATE.test(blockedOn)))) {
    return { action: { verb: "resolve", qitemId, actorSession, decision: text }, send: null };
  }
  const seat = String(item?.seat || row?.sourceSession || "");
  if (!SEAT_ADDRESS.test(seat) || PERSON_ADDRESS.test(seat)) return null;
  return {
    action: { verb: "annotate", qitemId, actorSession, annotation: text },
    send: { session: seat, text: `Reply from the person on ${qitemId}: ${text}`, actorSession: PERSON },
  };
}

// The approve/deny action for an item that offers one-tap approval, else null.
export function approveAction(item, decision) {
  if (item?.answer?.verb !== "approve" || !item.id) return null;
  return { verb: decision === "allow" ? "approve" : "deny", qitemId: item.id, actorSession: item.answer.actorSession || PERSON };
}

// A rig's Space: the one the top bar recorded for the rig (shared "openrig.rigSpaces", by Space id, so renaming the
// Space or its tab doesn't matter), else one holding a tab named after the rig, or (as before) a Space named after
// it. Same rule as openrig-topbar/rig-space.js (mods can't import each other).
function isRigSpace(sp, rigName, machine) {
  if (!sp || !rigName || (sp.machine || null) !== (machine || null)) return false;
  const recorded = (shared("openrig.rigSpaces") || {})[`${machine || ""}|${rigName}`];
  if (recorded && (spaces() || []).some((x) => x && x.id === recorded)) return recorded === sp.id;
  if ((sp.tabs || []).some((tb) => tb && tb.named && tb.name === rigName)) return true;
  return Boolean(sp.named && sp.name === rigName);
}

export default class OpenRigInbox extends View {
  init(_props, cx) {
    this.selectedIndex = 0;
    this.busyId = null;
    this.replyInput = InputState.new({ placeholder: "Type reply to escalation…" });
    if (checking()) return;

    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "next") {
          const items = (shared("openrig.state") || {}).needsYou || [];
          if (items.length > 0) {
            this.selectedIndex = (this.selectedIndex + 1) % items.length;
            run("layout.show", { id: "openrig-drawer" });
            run("layout.select", { stack: "openrig-drawer", child: "openrig-inbox" });
          }
          cx.notify();
        }
      }
    });
  }

  async close() {
    this.replyInput?.release?.();
  }

  jumpToSeat(seatObj) {
    if (!seatObj) return;
    const connMachine = (shared("openrig.conn") || {}).machine || null;
    const sp = (spaces() || []).find((s) => isRigSpace(s, seatObj.rigName, connMachine));
    if (sp) {
      run("space.select", { id: sp.id });
      run("layout.select", { stack: "openrig-stage", child: "openrig-tabs" });
      const tabIds = new Set((sp.tabs || []).map((tb) => tb.id));
      const paneHit = (panes() || []).find(
        (p) => p && tabIds.has(p.tab) && (p.name === seatObj.logicalId || p.title === seatObj.logicalId),
      );
      if (paneHit?.pane) run("pane.focus", { pane: paneHit.pane });
    } else if (seatObj.rigId || seatObj.rigName) {
      setShared("openrig.openRigSpace", {
        rigId: seatObj.rigId,
        rigName: seatObj.rigName,
        seatLogicalId: seatObj.logicalId,
        focus: true,
        nonce: Date.now(),
      });
    } else if (seatObj.herdrAddress) {
      run("pane.focus", { terminal: seatObj.herdrAddress });
    }
  }

  decideTerminalPrompt(item, option, cx) {
    const seat = item.seat;
    const key = String(option?.key || "");
    if (!seat || !key || this.busyId) return;
    this.busyId = item.id || seat;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await daemonPost("/api/transport/send", {
          session: seat,
          text: key,
          dangerouslyInteract: true,
          reason: `Human selected "${option.key}. ${option.label}" in Herdr OpenRig Inbox`,
        });
        if (!res.ok) notify({ title: "Permission reply failed", body: res.error || "Unknown error", level: "error" });
        else setShared("openrig.refresh", Date.now());
      } finally {
        this.busyId = null;
        cx.notify();
      }
    });
  }

  // Approve or Deny an item the daemon offers one-tap approval on (an attention item with answer.verb "approve",
  // a runner's permission ask among them): the Mission Control approve/deny verb, as the web Feed sends it.
  decidePermission(item, decision, cx) {
    const action = approveAction(item, decision);
    if (!action || this.busyId) return;
    this.busyId = item.id;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await daemonPost("/api/mission-control/action", action);
        if (!res.ok) notify({ title: "Decision failed", body: res.error || "Unknown error", level: "error" });
        else setShared("openrig.refresh", Date.now());
      } finally {
        this.busyId = null;
        cx.notify();
      }
    });
  }

  sendReply(item, text, cx) {
    const body = String(text || "").trim();
    if (!body || this.busyId) return;
    const id = item.id || item.qitemId || item.askId || "reply";
    this.busyId = id;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const qid = item.qitemId || item.id;
        const row = ((shared("openrig.state") || {}).queue || []).find((q) => q && q.qitemId === qid) || null;
        const plan = replyPlan(item, body, row);
        if (!plan) {
          notify({ title: "Reply not sent", body: "This item has no queue row or asking seat to reply to.", level: "error" });
          return;
        }
        // The message to the seat first: it's what reaches someone. The audit note after it is only a record.
        let res = plan.send ? await daemonPost("/api/transport/send", plan.send) : { ok: true };
        if (res.ok && plan.action) {
          const recorded = await daemonPost("/api/mission-control/action", plan.action);
          if (!plan.send) res = recorded;
          else if (!recorded.ok) notify({ title: "Reply sent, note not recorded", body: recorded.error || "Unknown error", level: "warning" });
        }
        if (!res.ok) notify({ title: "Reply failed", body: res.error || "Unknown error", level: "error" });
        else {
          this.replyInput.set_value("");
          setShared("openrig.refresh", Date.now());
        }
      } finally {
        this.busyId = null;
        cx.notify();
      }
    });
  }

  render(cx) {
    const t = theme();
    const snap = shared("openrig.state") || {};
    const items = snap.needsYou || [];
    const seats = snap.seats || [];
    const seatByName = new Map(seats.map((s) => [s.sessionName, s]));
    const activeIdx = items.length > 0 ? Math.min(this.selectedIndex, items.length - 1) : 0;
    const activeItem = items[activeIdx] || null;

    const content = v_flex()
      .id("openrig-inbox-scroll")
      .flex_1()
      .overflow_y_scrollbar()
      .p(14)
      .gap(10)
      .when(items.length === 0, (el) =>
        el.child(
          v_flex()
            .id("openrig-inbox-empty")
            .p(12)
            .gap(4)
            .rounded(10)
            .bg(t.background)
            .border(1)
            .border_color(t.border)
            .child(div().text_size(14).font_bold().text_color(t.foreground).child(snap.connected ? "All clear" : "Daemon offline"))
            .child(
              div()
                .w_full()
                .min_w(0)
                .text_size(13)
                .text_color(t.muted)
                .child(snap.connected ? "No permissions or escalations need you right now." : "Waiting for OpenRig daemon…"),
            ),
        ),
      )
      .children(
        items.map((item, idx) => {
          const id = String(item.id || item.askId || item.qitemId || idx);
          const isTerminalPerm = item.kind === "terminal_permission";
          const isPermission = isTerminalPerm || Boolean(approveAction(item, "allow"));
          const seatName = item.seat || item.sender || "";
          const seatObj = seatByName.get(seatName);
          const isSelected = idx === activeIdx;
          const options = Array.isArray(item.options) ? item.options : [];
          const isBusy = this.busyId === id || this.busyId === item.askId || this.busyId === seatName;

          return v_flex()
            .id(`inbox-${id}`)
            .p(12)
            .gap(8)
            .rounded(10)
            .bg(t.background)
            .border(1)
            .border_color(isSelected ? t.accent : t.border)
            .on_click((_e, cx) => {
              this.selectedIndex = idx;
              if (seatName) setShared("openrig.selectedSeat", seatName);
              cx.notify();
            })
            .child(
              h_flex()
                .items_center()
                .justify_between()
                .gap(8)
                .child(div().text_size(12).font_semibold().text_color(t.blocked).child(isPermission ? "▲ PERMISSION" : "▲ NEEDS YOU"))
                .when(Boolean(seatName), (el) =>
                  el.child(div().text_size(12).text_color(t.muted).truncate().child(seatName)),
                ),
            )
            .child(
              div()
                .text_size(14)
                .font_medium()
                .text_color(t.foreground)
                .child(item.title || item.summary || item.question || item.command || "Action required"),
            )
            .when(Boolean(item.detail || item.reason), (el) =>
              el.child(div().text_size(13).text_color(t.muted).child(String(item.detail || item.reason))),
            )
            .when(isTerminalPerm && options.length > 0, (el) =>
              el.child(
                v_flex()
                  .gap(6)
                  .children(
                    options.map((opt, optIdx) => {
                      const bg = opt.deny ? t.blocked : optIdx === 0 ? t.done : t.raised;
                      const fg = (opt.deny || optIdx === 0) ? (t.solid_foreground || t.foreground) : t.foreground;
                      const shortLabel = opt.label.length > 68 ? `${opt.label.slice(0, 65)}…` : opt.label;
                      return div()
                        .id(`term-opt-${id}-${opt.key}`)
                        .px(10)
                        .py(6)
                        .rounded(6)
                        .bg(bg)
                        .opacity(isBusy ? 0.6 : 1)
                        .text_color(fg)
                        .text_size(12.5)
                        .font_semibold()
                        .cursor_pointer()
                        .on_click((e, cx) => {
                          e.stop_propagation?.();
                          this.decideTerminalPrompt(item, opt, cx);
                        })
                        .child(`${opt.key}. ${shortLabel}`);
                    }),
                  ),
              ),
            )
            .child(
              h_flex()
                .gap(8)
                .items_center()
                .when(isPermission && !isTerminalPerm, (el) =>
                  el
                    .child(
                      div()
                        .id(`approve-${id}`)
                        .px(12)
                        .h(30)
                        .flex()
                        .items_center()
                        .rounded(6)
                        .bg(t.done)
                        .text_color(t.solid_foreground || t.foreground)
                        .text_size(13)
                        .font_semibold()
                        .on_click((e, cx) => {
                          e.stop_propagation?.();
                          this.decidePermission(item, "allow", cx);
                        })
                        .child("Approve"),
                    )
                    .child(
                      div()
                        .id(`deny-${id}`)
                        .px(12)
                        .h(30)
                        .flex()
                        .items_center()
                        .rounded(6)
                        .bg(t.blocked)
                        .text_color(t.solid_foreground || t.foreground)
                        .text_size(13)
                        .font_semibold()
                        .on_click((e, cx) => {
                          e.stop_propagation?.();
                          this.decidePermission(item, "deny", cx);
                        })
                        .child("Deny"),
                    ),
                )
                .when(Boolean(seatObj?.herdrAddress), (el) =>
                  el.child(
                    div()
                      .id(`jump-${id}`)
                      .px(10)
                      .h(30)
                      .flex()
                      .items_center()
                      .rounded(6)
                      .bg(t.raised)
                      .text_color(t.foreground)
                      .text_size(13)
                      .on_click((e) => {
                        e.stop_propagation?.();
                        this.jumpToSeat(seatObj);
                      })
                      .child("Jump"),
                  ),
                ),
            );
        }),
      )
      .when(Boolean(activeItem && !(activeItem.kind === "terminal_permission" || activeItem.kind === "permission" || activeItem.askId)), (el) =>
        el.child(
          v_flex()
            .mt(4)
            .p(12)
            .gap(8)
            .rounded(10)
            .bg(t.chrome)
            .border(1)
            .border_color(t.border)
            .child(div().text_size(12).font_semibold().text_color(t.muted).child("Reply"))
            .child(
              Input.new(this.replyInput)
                .px(10)
                .py(7)
                .rounded(7)
                .bg(t.background)
                .border(1)
                .border_color(t.input || t.border)
                .text_color(t.foreground)
                .text_size(14),
            )
            .child(
              h_flex()
                .justify_end()
                .child(
                  div()
                    .id("inbox-send-reply")
                    .px(14)
                    .h(32)
                    .flex()
                    .items_center()
                    .rounded(7)
                    .bg(t.solid)
                    .text_color(t.solid_foreground)
                    .text_size(13)
                    .font_semibold()
                    .on_click((_e, cx) => this.sendReply(activeItem, this.replyInput.value(), cx))
                    .child("Send reply"),
                ),
            ),
        ),
      );

    return v_flex()
      .id("openrig-inbox-root")
      .size_full()
      .bg(t.surface)
      .child(content);
  }
}
