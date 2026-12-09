// OpenRig Seat Inspector: shows selected seat metadata, runtime/model switcher
// (including Antigravity CLI), live herdr-core terminal tail, and seat controls
// (Pop Out, Interrupt, Handover, Restart).
import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { checking, exec, notify, openOverlay, run, setShared, shared, terminalRows, theme } from "herdr";

const RUNTIMES = ["antigravity", "claude", "codex", "pi"];

async function daemonCall(method, path, body) {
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
    const args = ["-fsS", "--max-time", "10", "-X", method];
    for (const [k, v] of Object.entries(headers)) args.push("-H", `${k}: ${v}`);
    if (raw !== null) args.push("--data-raw", raw);
    args.push(url);
    const r = await exec("curl", args, { on: conn.machine, timeout: 12000 });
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

export default class OpenRigInspector extends View {
  init() {
    this.busy = null;
  }

  runSeatAction(seat, label, path, body, cx) {
    if (this.busy) return;
    this.busy = label;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await daemonCall("POST", path, body);
        if (!res.ok) notify({ title: `${label} failed`, body: res.error || "Unknown error", level: "error" });
        else {
          notify({ title: `${label} requested`, body: seat.sessionName, level: "success" });
          setShared("openrig.refresh", Date.now());
        }
      } finally {
        this.busy = null;
        cx.notify();
      }
    });
  }

  popOut(seat) {
    if (!seat?.herdrAddress) return;
    openOverlay({
      kind: "window",
      key: `openrig-seat-${seat.sessionName}`,
      width: 780,
      height: 520,
      layout: {
        type: "column",
        children: [
          {
            id: `hdr-${seat.sessionName}`,
            type: "block",
            size: { px: 32 },
            content: {
              mod: "openrig-seat-header",
              props: {
                seat: seat.sessionName,
                title: `${seat.logicalId} · ${seat.rigName}`,
                runtime: seat.runtime,
                terminal: seat.herdrAddress,
              },
            },
          },
          {
            id: `term-${seat.sessionName}`,
            type: "block",
            content: { terminal: seat.herdrAddress },
          },
        ],
      },
    });
    run("pane.focus", { terminal: seat.herdrAddress });
  }

  render() {
    const t = theme();
    const snap = shared("openrig.state") || {};
    const seats = snap.seats || [];
    const selectedName = shared("openrig.selectedSeat");
    const seat = seats.find((s) => s.sessionName === selectedName) || seats[0] || null;

    if (!seat) {
      return v_flex()
        .id("openrig-inspector-empty")
        .size_full()
        .bg(t.surface)
        .p(16)
        .child(div().text_size(12).text_color(t.dim).child("Select a seat in the Fleet sidebar to inspect it."));
    }

    // Best-effort tail of attached herdr-core terminal rows (zero polling cost).
    let tailLines = [];
    if (!checking() && seat.herdrAddress) {
      const snapRows = terminalRows(seat.herdrAddress, 0, 128);
      if (snapRows?.rows?.length) {
        tailLines = snapRows.rows
          .map((row) => row.cells.map((c) => c.text || " ").join("").trimEnd())
          .filter((line) => line.length > 0)
          .slice(-10);
      }
    }

    const row = (k, v) =>
      h_flex()
        .justify_between()
        .gap(8)
        .child(div().text_size(11).text_color(t.dim).child(k))
        .child(div().text_size(11).text_color(t.foreground).truncate().child(String(v ?? "—")));

    const btn = (id, label, bg, fg, onClick) =>
      div()
        .id(id)
        .px(10)
        .h(26)
        .flex()
        .items_center()
        .rounded(6)
        .bg(bg)
        .text_color(fg)
        .text_size(11)
        .font_medium()
        .hover((s) => s.bg(t.hover))
        .on_click(onClick)
        .child(label);

    return v_flex()
      .id("openrig-inspector-root")
      .size_full()
      .bg(t.surface)
      .overflow_y_scrollbar()
      .p(12)
      .gap(10)
      .child(
        v_flex()
          .gap(2)
          .child(div().text_size(14).font_semibold().text_color(t.foreground).child(seat.logicalId))
          .child(div().text_size(11).text_color(t.muted).child(seat.sessionName)),
      )
      .child(
        v_flex()
          .p(10)
          .gap(5)
          .rounded(8)
          .bg(t.background)
          .border(1)
          .border_color(t.border)
          .child(row("Rig", seat.rigName))
          .child(row("Pod", seat.pod))
          .child(row("Runtime", seat.runtime))
          .child(row("Model", seat.model || "default"))
          .child(row("Status", seat.status))
          .child(row("Terminal", seat.herdrAddress || "not attached"))
          .child(row("Context", typeof seat.contextPercent === "number" ? `${Math.round(seat.contextPercent)}%` : "—")),
      )
      .child(
        h_flex()
          .gap(6)
          .when(Boolean(seat.herdrAddress), (el) =>
            el
              .child(btn("insp-popout", "Pop out", t.solid, t.solid_foreground, () => this.popOut(seat)))
              .child(
                btn("insp-interrupt", "Interrupt", t.raised, t.foreground, () =>
                  run("terminal.send_key", { keys: "ctrl-c", terminal: seat.herdrAddress }),
                ),
              ),
          )
          .child(
            btn("insp-handover", this.busy === "Handover" ? "…" : "Handover", t.raised, t.foreground, (_e, cx) =>
              this.runSeatAction(seat, "Handover", `/api/seat/handover/${encodeURIComponent(seat.sessionName)}`, {}, cx),
            ),
          )
          .child(
            btn("insp-restart", this.busy === "Restart" ? "…" : "Restart", t.raised, t.foreground, (_e, cx) =>
              this.runSeatAction(seat, "Restart", `/api/seat/restart/${encodeURIComponent(seat.sessionName)}`, {}, cx),
            ),
          ),
      )
      .child(
        v_flex()
          .gap(6)
          .child(div().text_size(11).font_semibold().text_color(t.muted).child("Switch runtime"))
          .child(
            h_flex()
              .gap(5)
              .children(
                RUNTIMES.map((rt) =>
                  div()
                    .id(`rt-${rt}`)
                    .px(8)
                    .h(24)
                    .flex()
                    .items_center()
                    .rounded(6)
                    .text_size(11)
                    .bg(seat.runtime === rt ? t.selected : t.background)
                    .text_color(seat.runtime === rt ? t.foreground : t.muted)
                    .border(1)
                    .border_color(t.border)
                    .on_click((_e, cx) =>
                      this.runSeatAction(seat, `Switch to ${rt}`, `/api/seat/set-runtime/${encodeURIComponent(seat.sessionName)}`, { runtime: rt }, cx),
                    )
                    .child(rt),
                ),
              ),
          ),
      )
      .when(tailLines.length > 0, (el) =>
        el.child(
          v_flex()
            .p(8)
            .gap(2)
            .rounded(8)
            .bg(t.background)
            .border(1)
            .border_color(t.border)
            .child(div().text_size(10).font_semibold().text_color(t.dim).child("TERMINAL TAIL"))
            .children(tailLines.map((line) => div().text_size(11).text_color(t.muted).truncate().child(line))),
        ),
      );
  }
}
