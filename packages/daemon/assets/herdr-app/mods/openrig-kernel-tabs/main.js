// Title and tab bar of the cmd-k kernel window (openrig-topbar/kernel-popup.js opens it): one tab per kernel agent,
// the shown one highlighted. Clicking a tab asks the top bar to show that agent; × closes the window (only the view:
// the seats' terminals keep running). Pressing the bar's empty part drags the window.
import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { closeOverlay, props, setShared, shared, theme } from "herdr";

const STATE = "openrig.kernelPopup";

export default class OpenRigKernelTabs extends View {
  async close() {
    // The window went (closed, its terminal ended, a layout switch): forget it, unless a newer copy replaced this one.
    const st = shared(STATE);
    const mine = props()?.nonce;
    if (st && mine && st.nonce === mine) setShared(STATE, null);
  }

  render() {
    const t = theme();
    const p = props() || {};
    const seats = Array.isArray(p.seats) ? p.seats : [];
    const snap = shared("openrig.state") || {};
    const statusOf = (name) => (snap.seats || []).find((s) => s.sessionName === name)?.status || "idle";
    const dot = (status) => (status === "blocked" ? t.blocked : status === "working" ? t.working : status === "done" ? t.done : t.idle);

    const tab = (s) => {
      const active = s.seat === p.selected;
      return h_flex()
        .id(`ktab-${s.seat}`)
        .px(10)
        .h(28)
        .gap(6)
        .items_center()
        .rounded(6)
        .bg(active ? t.selected : t.chrome)
        .border_b(2)
        .border_color(active ? t.accent : t.chrome)
        .text_size(13)
        .font_medium()
        .text_color(active ? t.foreground : t.muted)
        .hover((st) => st.bg(t.hover).text_color(t.foreground))
        .cursor_pointer()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(() => {
          if (!active) setShared("openrig.kernelPopupRequest", { seat: s.seat, nonce: Date.now() });
        })
        .child(div().w(8).h(8).rounded(4).bg(dot(statusOf(s.seat))))
        .child(s.logicalId || s.seat);
    };

    return h_flex()
      .id("openrig-kernel-tabs")
      .size_full()
      .px(10)
      .gap(6)
      .items_center()
      .justify_between()
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .child(
        h_flex()
          .gap(4)
          .items_center()
          .flex_1()
          .overflow_hidden()
          .child(div().pr(6).text_size(12).font_semibold().text_color(t.dim).child("KERNEL"))
          .children(seats.map(tab)),
      )
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(div().text_size(11).text_color(t.dim).child("⌘⇧[ ⌘⇧] switch · ⌘K close"))
          .child(
            div()
              .id("ktab-close")
              .px(8)
              .h(26)
              .flex()
              .items_center()
              .rounded(6)
              .text_size(14)
              .text_color(t.muted)
              .hover((st) => st.bg(t.hover).text_color(t.foreground))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click(() => {
                setShared(STATE, null);
                if (p.overlay) closeOverlay(p.overlay);
              })
              .child("×"),
          ),
      );
  }
}
