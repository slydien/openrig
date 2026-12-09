// OpenRig Queue & Rig Chatroom drawer tab.
// Lists active queue items, lets the operator create a new task (`POST /api/queue/create`),
// and shows the active rig's chatroom with inline send (`POST /api/rigs/:rigId/chat/send`).
import { View, div } from "gpui-kit";
import { Input, InputState, h_flex, v_flex } from "gpui-base";
import { checking, exec, notify, setShared, shared, theme } from "herdr";

async function daemonFetch(method, path, body) {
  const conn = shared("openrig.conn") || { baseUrl: "http://127.0.0.1:4242", token: null, machine: null };
  const url = `${String(conn.baseUrl || "http://127.0.0.1:4242").replace(/\/+$/, "")}${path}`;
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

export default class OpenRigQueue extends View {
  init(_props, cx) {
    this.subtab = "queue";
    this.chatMessages = [];
    this.lastRigId = null;
    this.taskTitle = InputState.new({ placeholder: "New queue item title…" });
    this.chatInput = InputState.new({ placeholder: "Message rig chatroom…" });
    if (checking()) return;
    this.loadChat(cx);
  }

  async close() {
    this.taskTitle?.release?.();
    this.chatInput?.release?.();
  }

  activeRig() {
    const snap = shared("openrig.state") || {};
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

  createTask(cx) {
    const title = String(this.taskTitle.value() || "").trim();
    if (!title) return;
    const selectedSeat = shared("openrig.selectedSeat");
    cx.spawn(async (cx) => {
      const res = await daemonFetch("POST", "/api/queue/create", {
        title,
        ...(selectedSeat ? { to: selectedSeat } : {}),
      });
      if (!res.ok) {
        notify({ title: "Queue create failed", body: res.error || "Unknown error", level: "error" });
      } else {
        this.taskTitle.set_value("");
        setShared("openrig.refresh", Date.now());
      }
      cx.notify();
    });
  }

  sendChat(cx) {
    const rig = this.activeRig();
    const message = String(this.chatInput.value() || "").trim();
    if (!rig || !message) return;
    cx.spawn(async (cx) => {
      const res = await daemonFetch("POST", `/api/rigs/${encodeURIComponent(rig.id)}/chat/send`, {
        sender: "operator",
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
    const queue = snap.queue || [];
    const rig = this.activeRig();
    if (!checking() && this.subtab === "chat" && rig && rig.id !== this.lastRigId) {
      this.loadChat(cx);
    }

    const toggle = (key, label) =>
      div()
        .id(`qsub-${key}`)
        .px(10)
        .h(24)
        .flex()
        .items_center()
        .rounded(6)
        .text_size(11)
        .font_medium()
        .bg(this.subtab === key ? t.selected : t.chrome)
        .text_color(this.subtab === key ? t.foreground : t.muted)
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
      .p(10)
      .gap(8)
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(toggle("queue", `Queue (${queue.length})`))
          .child(toggle("chat", rig ? `Chat · ${rig.name}` : "Chat")),
      )
      .when(this.subtab === "queue", (el) =>
        el
          .child(
            h_flex()
              .gap(6)
              .child(
                Input.new(this.taskTitle)
                  .flex_1()
                  .px(8)
                  .py(5)
                  .rounded(6)
                  .bg(t.background)
                  .border(1)
                  .border_color(t.input || t.border)
                  .text_color(t.foreground)
                  .text_size(12),
              )
              .child(
                div()
                  .id("queue-add-btn")
                  .px(10)
                  .h(28)
                  .flex()
                  .items_center()
                  .rounded(6)
                  .bg(t.solid)
                  .text_color(t.solid_foreground)
                  .text_size(11)
                  .font_semibold()
                  .on_click((_e, cx) => this.createTask(cx))
                  .child("Add"),
              ),
          )
          .child(
            v_flex()
              .id("queue-list-scroll")
              .flex_1()
              .overflow_y_scrollbar()
              .gap(6)
              .when(queue.length === 0, (empty) =>
                empty.child(div().p(8).text_size(12).text_color(t.dim).child("Queue is empty.")),
              )
              .children(
                queue.slice(0, 30).map((q, i) =>
                  v_flex()
                    .id(`qitem-${q.id || i}`)
                    .p(8)
                    .gap(3)
                    .rounded(6)
                    .bg(t.background)
                    .border(1)
                    .border_color(t.border)
                    .child(
                      h_flex()
                        .items_center()
                        .justify_between()
                        .child(div().text_size(12).font_medium().text_color(t.foreground).truncate().child(q.title || q.subject || q.id || "Item"))
                        .child(div().px(5).py(1).rounded(4).bg(t.raised).text_size(10).text_color(t.muted).child(String(q.status || "open"))),
                    )
                    .when(Boolean(q.to || q.assignee), (sub) =>
                      sub.child(div().text_size(11).text_color(t.dim).truncate().child(`→ ${q.to || q.assignee}`)),
                    ),
                ),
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
              .gap(6)
              .when(this.chatMessages.length === 0, (empty) =>
                empty.child(div().p(8).text_size(12).text_color(t.dim).child("No chatroom messages yet.")),
              )
              .children(
                this.chatMessages.map((m, i) =>
                  v_flex()
                    .id(`chat-${m.id || i}`)
                    .p(8)
                    .gap(2)
                    .rounded(6)
                    .bg(t.background)
                    .border(1)
                    .border_color(t.border)
                    .child(div().text_size(10).font_semibold().text_color(t.accent).child(m.sender || m.from || "agent"))
                    .child(div().text_size(12).text_color(t.foreground).child(m.body || m.text || m.message || "")),
                ),
              ),
          )
          .child(
            h_flex()
              .gap(6)
              .child(
                Input.new(this.chatInput)
                  .flex_1()
                  .px(8)
                  .py(5)
                  .rounded(6)
                  .bg(t.background)
                  .border(1)
                  .border_color(t.input || t.border)
                  .text_color(t.foreground)
                  .text_size(12),
              )
              .child(
                div()
                  .id("chat-send-btn")
                  .px(10)
                  .h(28)
                  .flex()
                  .items_center()
                  .rounded(6)
                  .bg(t.solid)
                  .text_color(t.solid_foreground)
                  .text_size(11)
                  .font_semibold()
                  .on_click((_e, cx) => this.sendChat(cx))
                  .child("Send"),
              ),
          ),
      );
  }
}
