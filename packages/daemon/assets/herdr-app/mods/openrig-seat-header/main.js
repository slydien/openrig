// 42 px live header for OpenRig seat stage and floating pop-out seat windows.
import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { checking, closeOverlay, openOverlay, props, run, setShared, shared, theme } from "herdr";

export default class OpenRigSeatHeader extends View {
  init(p) {
    if (!checking() && p?.terminal) {
      run("pane.focus", { terminal: p.terminal });
    }
  }

  render() {
    const t = theme();
    const p = props() || {};
    const seatName = p.seat || "";
    const terminal = p.terminal || null;
    const overlayId = p.overlay || null;
    const docked = Boolean(p.docked);
    const snap = shared("openrig.state") || {};
    const liveSeat = (snap.seats || []).find((s) => s.sessionName === seatName) || null;
    const status = liveSeat?.status || "idle";
    const statusColor = status === "blocked" ? t.blocked : status === "working" ? t.working : status === "done" ? t.done : t.idle;

    const btn = (id, label, onClick) =>
      div()
        .id(id)
        .px(10)
        .h(28)
        .flex()
        .items_center()
        .rounded(6)
        .text_size(13)
        .font_medium()
        .text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(onClick)
        .child(label);

    return h_flex()
      .id("openrig-seat-header")
      .size_full()
      .px(14)
      .gap(10)
      .items_center()
      .justify_between()
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .child(
        h_flex()
          .gap(9)
          .items_center()
          .flex_1()
          .overflow_hidden()
          .when(docked, (el) =>
            el.child(
              btn("sh-back", "← Pulse", () =>
                run("layout.select", { stack: "openrig-stage", child: "openrig-pulse" }),
              ),
            ),
          )
          .child(div().w(9).h(9).rounded(5).bg(statusColor))
          .child(div().text_size(14).font_semibold().text_color(t.foreground).truncate().child(p.title || seatName || "Seat"))
          .child(
            div()
              .px(7)
              .py(2)
              .rounded(5)
              .bg(t.background)
              .text_size(12)
              .text_color(t.muted)
              .child(p.runtime || liveSeat?.runtime || ""),
          ),
      )
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .when(Boolean(terminal), (el) =>
            el
              .child(btn("sh-focus", "Focus", () => run("pane.focus", { terminal })))
              .child(btn("sh-int", "Interrupt", () => run("terminal.send_key", { keys: "ctrl-c", terminal }))),
          )
          .when(docked && Boolean(terminal), (el) =>
            el.child(
              btn("sh-popout", "Pop out", () => {
                openOverlay({
                  kind: "window",
                  key: `openrig-seat-${seatName}`,
                  width: 820,
                  height: 540,
                  layout: {
                    type: "column",
                    children: [
                      {
                        id: `hdr-${seatName}`,
                        type: "block",
                        size: { px: 40 },
                        content: {
                          mod: "openrig-seat-header",
                          props: {
                            seat: seatName,
                            title: p.title || seatName,
                            runtime: p.runtime || liveSeat?.runtime || "",
                            terminal,
                          },
                        },
                      },
                      {
                        id: `term-${seatName}`,
                        type: "block",
                        content: { terminal },
                      },
                    ],
                  },
                });
                run("pane.focus", { terminal });
              }),
            ),
          )
          .child(
            btn("sh-inspect", "Inspect", () => {
              if (seatName) setShared("openrig.selectedSeat", seatName);
              run("layout.show", { id: "openrig-drawer" });
              run("layout.select", { stack: "openrig-drawer", child: "openrig-inspector" });
            }),
          )
          .when(Boolean(overlayId), (el) =>
            el.child(btn("sh-close", "×", () => closeOverlay(overlayId))),
          ),
      );
  }
}
