// OpenRig Sidebar: Herdr Spaces list with live status indicators, git branch,
// machine badge, compact rail support, and keyboard navigation.
// (Detailed rig/seat fleet tree lives in the Explorer -> Topology tab.)
import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import {
  checking,
  nextCommand,
  run,
  setAgentOrder,
  shared,
  spaces,
  theme,
} from "herdr";

function statusColor(status, t) {
  switch (status) {
    case "blocked":
    case "needs_you":
    case "attention":
      return t.blocked;
    case "working":
    case "running":
    case "busy":
      return t.working;
    case "done":
    case "finished":
      return t.done;
    default:
      return t.idle;
  }
}

export default class OpenRigFleet extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.size = { width: 300, height: 600 };
    if (checking()) return;

    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "focus") this.handle.focus();
        cx.notify();
      }
    });
  }

  selectSpace(sp) {
    if (!sp?.id) return;
    run("space.select", { id: sp.id });
    run("layout.select", { stack: "openrig-stage", child: "openrig-tabs" });
  }

  handleKey(e, cx) {
    // Never intercept modified shortcuts (alt/ctrl/cmd) — let Herdr's global keybindings handle them.
    if (e.modifiers?.alt || e.modifiers?.control || e.modifiers?.platform) return;
    const list = spaces() || [];
    if (!list.length) return;
    const idx = Math.max(0, list.findIndex((sp) => sp.active));
    if (e.key === "j" || e.key === "down") {
      this.selectSpace(list[(idx + 1) % list.length]);
      cx.notify();
    } else if (e.key === "k" || e.key === "up") {
      this.selectSpace(list[(idx - 1 + list.length) % list.length]);
      cx.notify();
    } else if (e.key === "enter") {
      this.selectSpace(list[idx]);
    } else if (e.key === "right" || e.key === "l") {
      run("pane.go", { direction: "right" });
    }
  }

  render() {
    const t = theme();
    const snap = shared("openrig.state") || {};
    const rail = (this.size?.width || 300) < 120;
    const spaceList = spaces() || [];

    const orderedAddrs = (snap.seats || [])
      .filter((s) => !(s.logicalId === "operator.human" && s.runtime === "terminal"))
      .map((s) => s.herdrAddress)
      .filter(Boolean);
    if (orderedAddrs.length > 0 && !checking()) setAgentOrder(orderedAddrs);

    return v_flex()
      .id("openrig-fleet-root")
      .size_full()
      .bg(t.chrome)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.handleKey(e, cx))
      .on_size_change((size, cx) => {
        this.size = size;
        cx.notify();
      })
      .child(
        h_flex()
          .px(14)
          .h(38)
          .items_center()
          .justify_between()
          .border_b(1)
          .border_color(t.border)
          .child(div().text_size(12).font_bold().text_color(t.muted).child("SPACES"))
          .when(!rail, (el) =>
            el.child(
              div()
                .text_size(12)
                .text_color(t.dim)
                .child(`${spaceList.length} ${spaceList.length === 1 ? "space" : "spaces"}`),
            ),
          ),
      )
      .child(
        v_flex()
          .id("openrig-fleet-scroll")
          .flex_1()
          .overflow_y_scrollbar()
          .p(8)
          .gap(4)
          .when(spaceList.length === 0, (el) =>
            el.child(
              div()
                .p(12)
                .text_size(13)
                .text_color(t.dim)
                .child("No spaces open yet."),
            ),
          )
          .children(
            spaceList.map((sp) => {
              const status = sp.status || "idle";
              const color = statusColor(status, t);
              const paneCount = (sp.tabs || []).reduce((sum, tb) => sum + (tb.panes || 0), 0);
              const statusGlyph = status === "working"
                ? div().w(14).text_size(13).text_color(color).frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90)
                : status === "blocked"
                  ? div().w(9).h(9).rounded(5).bg(color).loop("opacity", { from: 0.4, to: 1, period: 1100 })
                  : div().w(9).h(9).rounded(5).bg(color);

              return h_flex()
                .id(`space-${sp.id}`)
                .px(rail ? 10 : 12)
                .py(7)
                .gap(9)
                .items_center()
                .justify_between()
                .rounded(8)
                .bg(sp.active ? t.selected : t.chrome)
                .border(1)
                .border_color(sp.active ? t.accent : t.chrome)
                .hover((s) => s.bg(sp.active ? t.selected : t.hover))
                .on_click(() => this.selectSpace(sp))
                .child(
                  h_flex()
                    .gap(9)
                    .items_center()
                    .flex_1()
                    .overflow_hidden()
                    .child(statusGlyph)
                    .child(
                      rail
                        ? div()
                            .text_size(13)
                            .font_semibold()
                            .text_color(sp.active ? t.foreground : t.muted)
                            .child(String(sp.name || "?").slice(0, 2).toUpperCase())
                        : v_flex()
                            .flex_1()
                            .overflow_hidden()
                            .gap(1)
                            .child(
                              div()
                                .text_size(14)
                                .font_semibold()
                                .text_color(sp.active ? t.foreground : t.muted)
                                .truncate()
                                .child(sp.name || "Space"),
                            )
                            .when(Boolean(sp.branch || paneCount > 1), (sub) =>
                              sub.child(
                                div()
                                  .text_size(11.5)
                                  .text_color(t.dim)
                                  .truncate()
                                  .child(
                                    [sp.branch, paneCount > 1 ? `${paneCount} panes` : null]
                                      .filter(Boolean)
                                      .join(" · "),
                                  ),
                              ),
                            ),
                    ),
                )
                .when(!rail, (el) =>
                  el.child(
                    div()
                      .px(6)
                      .py(2)
                      .rounded(5)
                      .bg(t.background)
                      .text_size(11)
                      .text_color(t.dim)
                      .child(sp.machine || "local"),
                  ),
                );
            }),
          ),
      );
  }
}
