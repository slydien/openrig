// 32 px live header for OpenRig seat cells and floating pop-out seat windows.
// Presses outside buttons drag the floating window; buttons stop propagation.
// Closing a pop-out window ONLY closes the overlay — it NEVER kills the seat!
import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { checking, closeOverlay, openOverlay, props, run, setShared, shared, theme } from "herdr";

export default class OpenRigSeatHeader extends View {
  init(p) {
    if (!checking() && p?.terminal) {
      // Once the newly mounted seat block renders, hand keyboard focus straight to it.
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
        .px(7)
        .h(22)
        .flex()
        .items_center()
        .rounded(4)
        .text_size(11)
        .text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(onClick)
        .child(label);

    return h_flex()
      .id("openrig-seat-header")
      .size_full()
      .px(10)
      .gap(8)
      .items_center()
      .justify_between()
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .child(
        h_flex()
          .gap(7)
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
          .child(div().w(8).h(8).rounded(4).bg(statusColor))
          .child(div().text_size(12).font_semibold().text_color(t.foreground).truncate().child(p.title || seatName || "Seat"))
          .child(div().text_size(11).text_color(t.dim).truncate().child(p.runtime || liveSeat?.runtime || "")),
      )
      .child(
        h_flex()
          .gap(4)
          .items_center()
          .when(Boolean(terminal), (el) =>
            el
              .child(btn("sh-focus", "Focus", () => run("pane.focus", { terminal })))
              .child(btn("sh-int", "Int", () => run("terminal.send_key", { keys: "ctrl-c", terminal }))),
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
                        size: { px: 32 },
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
