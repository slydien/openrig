// OpenRig Queue & Rig Chatroom drawer tab.
import { View, div } from "gpui-kit";
import { Input, InputState, h_flex, v_flex } from "gpui-base";
import { checking, exec, notify, setShared, shared, spaces, theme } from "herdr";

async function daemonFetch(method, path, body) {
  const conn = shared("openrig.conn") || { baseUrl: "http://127.0.0.1:7433", token: null, machine: null };
  const url = `${String(conn.baseUrl || "http://127.0.0.1:7433").replace(/\/+$/, "")}${path}`;
  const headers = { Accept: "application/json" };
  if (conn.token) headers["Authorization"] = `Bearer ${conn.token}`;
  let raw = null;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    raw = JSON.stringify(body);
  }
  if (conn.machine) {
    const args = ["-fsS", "--max-time", "6", "-X", method];
    for (const [k, v] of Object.entries(headers)) args.push("-H", `${k}: ${v}`);
    if (raw !== null) args.push("--data-raw", raw);
    args.push(url);
    const r = await exec("curl", args, { on: conn.machine, timeout: 7500 });
    let json = null;
    try { json = r.stdout ? JSON.parse(r.stdout) : null; } catch { /* ignore */ }
    return { ok: r.code === 0, json, error: r.code === 0 ? null : (r.stderr || r.stdout || `exit ${r.code}`).trim() };
  }
  const resp = await fetch(url, { method, headers, ...(raw !== null ? { body: raw } : {}) });
  const text = await resp.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
  return { ok: resp.ok, json, error: resp.ok ? null : (json?.error || text || `HTTP ${resp.status}`) };
}

const OPEN_STATES = new Set(["pending", "in-progress", "blocked"]);

// The person, as the app can honestly name them (the web UI records the same actor).
const PERSON = "human@host";

// A rig's Space: the one the top bar recorded for the rig (shared "openrig.rigSpaces", by Space id), else one holding a
// tab named after the rig, or (as before) a Space named after it. Same rule as openrig-topbar/rig-space.js.
function isRigSpace(sp, rigName, machine) {
  if (!sp || !rigName || (sp.machine || null) !== (machine || null)) return false;
  const recorded = (shared("openrig.rigSpaces") || {})[`${machine || ""}|${rigName}`];
  if (recorded && (spaces() || []).some((x) => x && x.id === recorded)) return recorded === sp.id;
  if ((sp.tabs || []).some((tb) => tb && tb.named && tb.name === rigName)) return true;
  return Boolean(sp.named && sp.name === rigName);
}

// A row's one line: its summary, else the start of its body.
function queueTitle(q) {
  const summary = String(q.summary || "").trim();
  if (summary) return summary;
  const first = String(q.body || "").trim().split("\n")[0] || "";
  return first || q.qitemId || "Queue row";
}

export default class OpenRigQueue extends View {
  init(_props, cx) {
    this.subtab = "queue";
    this.chatMessages = [];
    this.lastRigId = null;
    this.expandedId = null;
    this.chatInput = InputState.new({ placeholder: "Message rig chatroom…" });
    if (checking()) return;
    this.loadChat(cx);
  }

  async close() {
    this.chatInput?.release?.();
  }

  // The rig the person is looking at: the one whose Space is shown, else the selected seat's, else the first.
  activeRig() {
    const snap = shared("openrig.state") || {};
    const machine = (shared("openrig.conn") || {}).machine || null;
    const shown = (spaces() || []).find((sp) => sp && sp.active);
    if (shown) {
      const rig = (snap.rigs || []).find((r) => r && isRigSpace(shown, r.name, machine));
      if (rig) return rig;
    }
    const selectedSeat = shared("openrig.selectedSeat");
    if (selectedSeat) {
      const seat = (snap.seats || []).find((s) => s.sessionName === selectedSeat);
      if (seat) return (snap.rigs || []).find((r) => r.id === seat.rigId) || null;
    }
    return (snap.rigs || [])[0] || null;
  }

  loadChat(cx) {
    const rig = this.activeRig();
    if (!rig) return;
    this.lastRigId = rig.id;
    cx.spawn(async (cx) => {
      const res = await daemonFetch("GET", `/api/rigs/${encodeURIComponent(rig.id)}/chat/history?limit=30`);
      if (res.ok) {
        this.chatMessages = Array.isArray(res.json?.messages) ? res.json.messages : Array.isArray(res.json) ? res.json : [];
        cx.notify();
      }
    });
  }

  sendChat(cx) {
    const rig = this.activeRig();
    const message = String(this.chatInput.value() || "").trim();
    if (!rig || !message) return;
    cx.spawn(async (cx) => {
      const res = await daemonFetch("POST", `/api/rigs/${encodeURIComponent(rig.id)}/chat/send`, {
        // The app has no seat identity: it sends as the daemon's unattributed person, recorded as claimed.
        sender: PERSON,
        body: message,
      });
      if (!res.ok) {
        notify({ title: "Chat send failed", body: res.error || "Unknown error", level: "error" });
      } else {
        this.chatInput.set_value("");
        this.loadChat(cx);
      }
      cx.notify();
    });
  }

  render(cx) {
    const t = theme();
    const snap = shared("openrig.state") || {};
    // Open work only (the bridge asks the daemon for pending, in-progress and blocked rows), newest first.
    const queue = (snap.queue || [])
      .filter((q) => q && OPEN_STATES.has(q.state))
      .sort((a, b) => String(b.tsUpdated || b.tsCreated || "").localeCompare(String(a.tsUpdated || a.tsCreated || "")));
    const rig = this.activeRig();
    if (!checking() && this.subtab === "chat" && rig && rig.id !== this.lastRigId) {
      this.loadChat(cx);
    }

    const toggle = (key, label) =>
      div()
        .id(`qsub-${key}`)
        .px(12)
        .h(30)
        .flex()
        .items_center()
        .rounded(7)
        .text_size(13)
        .font_medium()
        .bg(this.subtab === key ? t.selected : t.chrome)
        .text_color(this.subtab === key ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          this.subtab = key;
          if (key === "chat") this.loadChat(cx);
          cx.notify();
        })
        .child(label);

    return v_flex()
      .id("openrig-queue-root")
      .size_full()
      .bg(t.surface)
      .p(14)
      .gap(10)
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(toggle("queue", `Queue (${queue.length})`))
          .child(toggle("chat", rig ? `Chat · ${rig.name}` : "Chat")),
      )
      .when(this.subtab === "queue", (el) =>
        el.child(
          v_flex()
            .id("queue-list-scroll")
            .flex_1()
            .overflow_y_scrollbar()
            .gap(8)
            .when(queue.length === 0, (empty) =>
              empty.child(div().p(10).text_size(14).text_color(t.dim).child("No open queue rows.")),
            )
            .children(
              queue.map((q, i) => {
                const id = String(q.qitemId || i);
                const expanded = this.expandedId === id;
                const stateColor = q.state === "blocked" ? t.blocked : q.state === "in-progress" ? t.working : t.muted;
                return v_flex()
                  .id(`qitem-${id}`)
                  .p(10)
                  .gap(4)
                  .rounded(8)
                  .bg(t.background)
                  .border(1)
                  .border_color(expanded ? t.accent : t.border)
                  .cursor_pointer()
                  .on_click((_e, cx) => {
                    this.expandedId = expanded ? null : id;
                    cx.notify();
                  })
                  .child(
                    h_flex()
                      .items_center()
                      .justify_between()
                      .gap(6)
                      .child(div().flex_1().min_w(0).text_size(14).font_medium().text_color(t.foreground).truncate().child(queueTitle(q)))
                      .child(div().px(6).py(2).rounded(5).bg(t.raised).text_size(11).text_color(stateColor).child(String(q.state || "?"))),
                  )
                  .child(
                    div()
                      .text_size(12)
                      .text_color(t.dim)
                      .truncate()
                      .child(`${q.sourceSession || "?"} → ${q.destinationSession || "?"}`),
                  )
                  .when(expanded, (body) =>
                    body.child(
                      div()
                        .id(`qbody-${id}`)
                        .mt(4)
                        .w_full()
                        .min_w(0)
                        .text_size(13)
                        .text_color(t.muted)
                        .child(String(q.body || "(no body)")),
                    ),
                  );
              }),
            ),
        ),
      )
      .when(this.subtab === "chat", (el) =>
        el
          .child(
            v_flex()
              .id("chat-list-scroll")
              .flex_1()
              .overflow_y_scrollbar()
              .gap(8)
              .when(this.chatMessages.length === 0, (empty) =>
                empty.child(div().p(10).text_size(14).text_color(t.dim).child("No chatroom messages yet.")),
              )
              .children(
                this.chatMessages.map((m, i) =>
                  v_flex()
                    .id(`chat-${m.id || i}`)
                    .p(10)
                    .gap(3)
                    .rounded(8)
                    .bg(t.background)
                    .border(1)
                    .border_color(t.border)
                    .child(div().text_size(12).font_semibold().text_color(t.accent).child(m.sender || m.from || "agent"))
                    .child(div().text_size(14).text_color(t.foreground).child(m.body || m.text || m.message || "")),
                ),
              ),
          )
          .child(
            h_flex()
              .gap(8)
              .child(
                Input.new(this.chatInput)
                  .flex_1()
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
                div()
                  .id("chat-send-btn")
                  .px(14)
                  .h(34)
                  .flex()
                  .items_center()
                  .rounded(7)
                  .bg(t.solid)
                  .text_color(t.solid_foreground)
                  .text_size(13)
                  .font_semibold()
                  .hover((s) => s.bg(t.accent))
                  .on_click((_e, cx) => this.sendChat(cx))
                  .child("Send"),
              ),
          ),
      );
  }
}
