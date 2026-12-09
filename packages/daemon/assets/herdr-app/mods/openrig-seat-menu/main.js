// Right-click context menu popup for an OpenRig seat in the Fleet sidebar.
import { View, div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { closeOverlay, exec, notify, openOverlay, props, run, setShared, shared, theme } from "herdr";

async function daemonPost(path) {
  const conn = shared("openrig.conn") || { baseUrl: "http://127.0.0.1:7433", token: null, machine: null };
  const url = `${String(conn.baseUrl || "http://127.0.0.1:7433").replace(/\/+$/, "")}${path}`;
  const headers = { Accept: "application/json", "Content-Type": "application/json" };
  if (conn.token) headers["Authorization"] = `Bearer ${conn.token}`;
  if (conn.machine) {
    const args = ["-fsS", "--max-time", "8", "-X", "POST", "--data-raw", "{}"];
    for (const [k, v] of Object.entries(headers)) args.push("-H", `${k}: ${v}`);
    args.push(url);
    const r = await exec("curl", args, { on: conn.machine, timeout: 9500 });
    return { ok: r.code === 0, error: r.code === 0 ? null : (r.stderr || r.stdout || `exit ${r.code}`).trim() };
  }
  const resp = await fetch(url, { method: "POST", headers, body: "{}" });
  return { ok: resp.ok, error: resp.ok ? null : (await resp.text()) || `HTTP ${resp.status}` };
}

export default class OpenRigSeatMenu extends View {
  render() {
    const t = theme();
    const p = props() || {};
    const seat = p.seat || {};
    const overlayId = p.overlay;

    const item = (id, label, onClick, danger = false) =>
      div()
        .id(id)
        .px(12)
        .h(32)
        .flex()
        .items_center()
        .rounded(6)
        .text_size(14)
        .text_color(danger ? t.blocked : t.foreground)
        .hover((s) => s.bg(t.hover))
        .on_click((e, cx) => {
          onClick(e, cx);
          if (overlayId) closeOverlay(overlayId);
        })
        .child(label);

    return v_flex()
      .id("openrig-seat-menu")
      .size_full()
      .p(8)
      .gap(3)
      .bg(t.popover || t.surface)
      .child(div().px(10).py(5).text_size(12).font_semibold().text_color(t.muted).truncate().child(seat.sessionName || "Seat"))
      .when(Boolean(seat.herdrAddress), (el) =>
        el
          .child(item("sm-focus", "Focus terminal", () => run("pane.focus", { terminal: seat.herdrAddress })))
          .child(
            item("sm-popout", "Pop out window", () => {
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
            }),
          )
          .child(item("sm-int", "Interrupt (Ctrl+C)", () => run("terminal.send_key", { keys: "ctrl-c", terminal: seat.herdrAddress }))),
      )
      .child(
        item("sm-inspect", "Inspect seat", () => {
          if (seat.sessionName) setShared("openrig.selectedSeat", seat.sessionName);
          run("layout.show", { id: "openrig-drawer" });
          run("layout.select", { stack: "openrig-drawer", child: "openrig-inspector" });
        }),
      )
      .child(
        item("sm-handover", "Handover seat", (_e, cx) => {
          cx.spawn(async () => {
            const res = await daemonPost(`/api/seat/handover/${encodeURIComponent(seat.sessionName || "")}`);
            if (!res.ok) notify({ title: "Handover failed", body: res.error || "error", level: "error" });
            else setShared("openrig.refresh", Date.now());
          });
        }),
      )
      .child(
        item(
          "sm-restart",
          "Restart seat",
          (_e, cx) => {
            cx.spawn(async () => {
              const res = await daemonPost(`/api/seat/restart/${encodeURIComponent(seat.sessionName || "")}`);
              if (!res.ok) notify({ title: "Restart failed", body: res.error || "error", level: "error" });
              else setShared("openrig.refresh", Date.now());
            });
          },
          true,
        ),
      );
  }
}
