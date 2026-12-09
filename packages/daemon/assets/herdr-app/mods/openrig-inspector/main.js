// OpenRig Seat Inspector: spacious seat detail card, runtime switcher
// (Antigravity / Claude / Codex / Pi), live terminal tail, and seat controls.
import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { checking, exec, layout, notify, openOverlay, run, setShared, shared, terminalRows, theme } from "herdr";

const RUNTIMES = ["antigravity", "claude", "codex", "pi"];

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children || []) {
    const hit = findNode(child, id);
    if (hit) return hit;
  }
  return null;
}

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

  openInStage(seat) {
    if (!seat?.herdrAddress) return;
    const tree = layout();
    const cloned = tree ? JSON.parse(JSON.stringify(tree)) : null;
    const hdr = cloned ? findNode(cloned, "openrig-seat-stage-header") : null;
    const body = cloned ? findNode(cloned, "openrig-seat-stage-body") : null;
    if (hdr && body) {
      hdr.content = {
        mod: "openrig-seat-header",
        props: {
          docked: true,
          seat: seat.sessionName,
          title: `${seat.logicalId} · ${seat.rigName}`,
          runtime: seat.runtime,
          terminal: seat.herdrAddress,
        },
      };
      body.content = { terminal: seat.herdrAddress };
      run("layout.set", { layout: cloned });
      run("layout.select", { stack: "openrig-stage", child: "openrig-seat-view" });
      run("pane.focus", { terminal: seat.herdrAddress });
    }
  }

  popOut(seat) {
    if (!seat?.herdrAddress) return;
    openOverlay({
      kind: "window",
      key: `openrig-seat-${seat.sessionName}`,
      width: 820,
      height: 540,
      layout: {
        type: "column",
        children: [
          {
            id: `hdr-${seat.sessionName}`,
            type: "block",
            size: { px: 40 },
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
        .p(20)
        .child(div().text_size(14).text_color(t.dim).child("Select a seat in the Fleet sidebar to inspect it."));
    }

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
        .gap(10)
        .py(2)
        .child(div().text_size(13).text_color(t.dim).child(k))
        .child(div().text_size(13).font_medium().text_color(t.foreground).truncate().child(String(v ?? "—")));

    const btn = (id, label, bg, fg, onClick) =>
      div()
        .id(id)
        .px(11)
        .h(30)
        .flex()
        .items_center()
        .rounded(7)
        .bg(bg)
        .text_color(fg)
        .text_size(13)
        .font_medium()
        .hover((s) => s.bg(t.hover))
        .on_click(onClick)
        .child(label);

    return v_flex()
      .id("openrig-inspector-root")
      .size_full()
      .bg(t.surface)
      .overflow_y_scrollbar()
      .p(16)
      .gap(14)
      .child(
        v_flex()
          .gap(3)
          .child(div().text_size(17).font_semibold().text_color(t.foreground).child(seat.logicalId))
          .child(div().text_size(13).text_color(t.muted).child(seat.sessionName)),
      )
      .child(
        v_flex()
          .p(12)
          .gap(4)
          .rounded(10)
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
        v_flex()
          .gap(8)
          .when(Boolean(seat.herdrAddress), (el) =>
            el.child(
              h_flex()
                .flex_wrap()
                .gap(8)
                .child(btn("insp-stage", "Open in Stage", t.solid, t.solid_foreground, () => this.openInStage(seat)))
                .child(btn("insp-popout", "Pop out", t.raised, t.foreground, () => this.popOut(seat)))
                .child(
                  btn("insp-interrupt", "Interrupt", t.raised, t.foreground, () =>
                    run("terminal.send_key", { keys: "ctrl-c", terminal: seat.herdrAddress }),
                  ),
                ),
            ),
          )
          .child(
            h_flex()
              .gap(8)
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
          ),
      )
      .child(
        v_flex()
          .gap(8)
          .child(div().text_size(12).font_semibold().text_color(t.muted).child("SWITCH RUNTIME"))
          .child(
            h_flex()
              .flex_wrap()
              .gap(6)
              .children(
                RUNTIMES.map((rt) =>
                  div()
                    .id(`rt-${rt}`)
                    .px(10)
                    .h(28)
                    .flex()
                    .items_center()
                    .rounded(6)
                    .text_size(13)
                    .font_medium()
                    .bg(seat.runtime === rt || (rt === "claude" && seat.runtime === "claude-code") ? t.selected : t.background)
                    .text_color(seat.runtime === rt || (rt === "claude" && seat.runtime === "claude-code") ? t.foreground : t.muted)
                    .border(1)
                    .border_color(t.border)
                    .hover((s) => s.bg(t.hover))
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
            .p(12)
            .gap(3)
            .rounded(10)
            .bg(t.background)
            .border(1)
            .border_color(t.border)
            .child(div().text_size(11).font_semibold().text_color(t.dim).child("TERMINAL TAIL"))
            .children(tailLines.map((line) => div().text_size(12).text_color(t.muted).truncate().child(line))),
        ),
      );
  }
}
