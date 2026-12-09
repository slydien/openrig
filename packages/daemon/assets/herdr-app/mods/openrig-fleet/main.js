// OpenRig Fleet Sidebar: Rigs -> Seats tree with crisp Geist typography,
// live herdr-core OSC 7501 status, Antigravity/Claude/Codex/Pi icons,
// context % pill, direct main-stage docking on click, right-click menu, and Herdr Spaces.
import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import {
  agents,
  checking,
  focused,
  layout,
  layoutOptions,
  nextCommand,
  openOverlay,
  run,
  setAgentOrder,
  setShared,
  shared,
  spaces,
  theme,
} from "herdr";

const RUNTIME_ICONS = {
  antigravity: { path: "icons/antigravity.svg", tint: false },
  agy: { path: "icons/antigravity.svg", tint: false },
  claude: { path: "icons/claude.svg", tint: false },
  "claude-code": { path: "icons/claude.svg", tint: false },
  codex: { path: "icons/codex.svg", tint: true },
  pi: { path: "icons/pi.svg", tint: true },
  omp: { path: "icons/pi.svg", tint: true },
};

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

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children || []) {
    const hit = findNode(child, id);
    if (hit) return hit;
  }
  return null;
}

function openSeatInStage(seat) {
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
    return;
  }
  popOutSeat(seat);
}

function popOutSeat(seat) {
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

export default class OpenRigFleet extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.collapsed = new Set();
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

  selectSeat(seat, openInStage) {
    setShared("openrig.selectedSeat", seat.sessionName);
    if (openInStage && seat.herdrAddress) {
      openSeatInStage(seat);
    } else if (seat.herdrAddress) {
      run("pane.focus", { terminal: seat.herdrAddress });
    } else {
      run("layout.show", { id: "openrig-drawer" });
      run("layout.select", { stack: "openrig-drawer", child: "openrig-inspector" });
    }
  }

  handleKey(e, cx) {
    // Never intercept modified shortcuts (alt/ctrl/cmd) — let Herdr's global keybindings handle them.
    if (e.modifiers?.alt || e.modifiers?.control || e.modifiers?.platform) return;
    const snap = shared("openrig.state") || {};
    const opts = layoutOptions();
    const hideLegacyTui = opts.hide_legacy_tui_seat !== false;
    const list = (snap.seats || []).filter((s) => !(hideLegacyTui && s.logicalId === "operator.human" && s.runtime === "terminal"));
    if (!list.length) return;
    const cur = shared("openrig.selectedSeat");
    const idx = Math.max(0, list.findIndex((s) => s.sessionName === cur));
    if (e.key === "j" || e.key === "down") {
      const next = list[(idx + 1) % list.length];
      setShared("openrig.selectedSeat", next.sessionName);
      cx.notify();
    } else if (e.key === "k" || e.key === "up") {
      const prev = list[(idx - 1 + list.length) % list.length];
      setShared("openrig.selectedSeat", prev.sessionName);
      cx.notify();
    } else if (e.key === "enter") {
      this.selectSeat(list[idx], true);
    } else if (e.key === "right" || e.key === "l") {
      run("pane.go", { direction: "right" });
    }
  }

  renderIcon(runtime, t) {
    const spec = RUNTIME_ICONS[runtime];
    if (!spec) {
      return div()
        .w(18)
        .h(18)
        .rounded(4)
        .bg(t.raised)
        .text_size(11)
        .font_semibold()
        .text_color(t.muted)
        .flex()
        .items_center()
        .justify_center()
        .child((runtime || "?").slice(0, 1).toUpperCase());
    }
    if (spec.tint) return svg(spec.path).w(18).h(18).text_color(t.muted);
    return image(spec.path).w(18).h(18);
  }

  render() {
    const t = theme();
    const opts = layoutOptions();
    const snap = shared("openrig.state") || {};
    const rigs = snap.rigs || [];
    const selectedSeat = shared("openrig.selectedSeat") || null;
    const focusedTerm = focused()?.terminal || null;
    const rail = (this.size?.width || 300) < 120;
    const hideLegacyTui = opts.hide_legacy_tui_seat !== false;

    const orderedAddrs = (snap.seats || [])
      .filter((s) => !(hideLegacyTui && s.logicalId === "operator.human" && s.runtime === "terminal"))
      .map((s) => s.herdrAddress)
      .filter(Boolean);
    if (orderedAddrs.length > 0 && !checking()) setAgentOrder(orderedAddrs);

    const liveAgentMap = new Map((agents() || []).map((a) => [a.address, a]));
    const connMachine = (shared("openrig.conn") || {}).machine || null;
    const allSpaces = spaces() || [];

    const rigRows = [];
    for (const rig of rigs) {
      const isCollapsed = this.collapsed.has(rig.id);
      const rigSeats = (rig.seats || []).filter((s) => !(hideLegacyTui && s.logicalId === "operator.human" && s.runtime === "terminal"));
      const blockedCount = rigSeats.filter((s) => (liveAgentMap.get(s.herdrAddress)?.status || s.status) === "blocked").length;
      const rigSpace = allSpaces.find((sp) => sp && sp.name === rig.name && (sp.machine || null) === connMachine) || null;
      const openRigSpace = () => {
        if (rigSpace) {
          run("space.select", { id: rigSpace.id });
          run("layout.select", { stack: "openrig-stage", child: "openrig-tabs" });
        } else {
          setShared("openrig.openRigSpace", { rigId: rig.id, rigName: rig.name, focus: true, nonce: Date.now() });
        }
      };

      rigRows.push(
        h_flex()
          .id(`rig-${rig.id}`)
          .px(rail ? 8 : 10)
          .h(34)
          .items_center()
          .justify_between()
          .rounded(7)
          .bg(rigSpace?.active ? t.raised : t.chrome)
          .hover((s) => s.bg(t.hover))
          .on_click(() => openRigSpace())
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .flex_1()
              .overflow_hidden()
              .child(
                div()
                  .id(`rig-toggle-${rig.id}`)
                  .w(18)
                  .h(24)
                  .flex()
                  .items_center()
                  .justify_center()
                  .rounded(4)
                  .text_size(12)
                  .text_color(t.dim)
                  .hover((s) => s.bg(t.background).text_color(t.foreground))
                  .on_click((e, cx) => {
                    e.stop_propagation?.();
                    if (this.collapsed.has(rig.id)) this.collapsed.delete(rig.id);
                    else this.collapsed.add(rig.id);
                    cx.notify();
                  })
                  .child(isCollapsed ? "▸" : "▾"),
              )
              .child(
                div()
                  .text_size(14)
                  .font_bold()
                  .text_color(t.foreground)
                  .truncate()
                  .child(rail ? rig.name.slice(0, 2).toUpperCase() : rig.name),
              ),
          )
          .when(!rail, (el) =>
            el.child(
              h_flex()
                .gap(5)
                .items_center()
                .when(blockedCount > 0, (b) =>
                  b.child(div().px(6).py(1).rounded(5).bg(t.blocked).text_color(t.solid_foreground || t.foreground).text_size(11).font_semibold().child(String(blockedCount))),
                )
                .child(
                  div()
                    .id(`rig-space-${rig.id}`)
                    .px(6)
                    .py(2)
                    .rounded(5)
                    .bg(rigSpace ? t.selected : t.background)
                    .text_size(11)
                    .font_medium()
                    .text_color(rigSpace ? t.foreground : t.muted)
                    .hover((s) => s.bg(t.accent).text_color(t.solid_foreground || t.foreground))
                    .on_click((e) => {
                      e.stop_propagation?.();
                      openRigSpace();
                    })
                    .child(rigSpace ? `⊞ ${rigSeats.length}` : `+ Space`),
                ),
            ),
          ),
      );

      if (!isCollapsed) {
        for (const seat of rigSeats) {
          const live = seat.herdrAddress ? liveAgentMap.get(seat.herdrAddress) : null;
          const status = live?.status || seat.status || "idle";
          const isSelected = selectedSeat === seat.sessionName || (focusedTerm && focusedTerm === seat.herdrAddress);
          const color = statusColor(status, t);

          const statusGlyph = status === "working"
            ? div().w(14).text_size(13).text_color(color).frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90)
            : status === "blocked"
              ? div().w(9).h(9).rounded(5).bg(color).loop("opacity", { from: 0.4, to: 1, period: 1100 })
              : div().w(9).h(9).rounded(5).bg(color);

          rigRows.push(
            h_flex()
              .id(`seat-${seat.sessionName}`)
              .px(rail ? 10 : 12)
              .py(6)
              .gap(9)
              .items_center()
              .justify_between()
              .rounded(8)
              .bg(isSelected ? t.selected : t.chrome)
              .border(1)
              .border_color(isSelected ? t.accent : t.chrome)
              .hover((s) => s.bg(isSelected ? t.selected : t.hover))
              .on_click(() => this.selectSeat(seat, true))
              .on_mouse_down("right", (_e, cx) => {
                cx.stop_propagation();
                setShared("openrig.selectedSeat", seat.sessionName);
                openOverlay({
                  mod: "openrig-seat-menu",
                  kind: "popup",
                  at: "pointer",
                  width: 250,
                  height: 270,
                  props: { seat },
                });
              })
              .child(
                h_flex()
                  .gap(9)
                  .items_center()
                  .flex_1()
                  .overflow_hidden()
                  .child(statusGlyph)
                  .child(this.renderIcon(seat.runtime, t))
                  .when(!rail, (el) =>
                    el.child(
                      v_flex()
                        .flex_1()
                        .overflow_hidden()
                        .gap(1)
                        .child(
                          div()
                            .text_size(14)
                            .font_semibold()
                            .text_color(seat.alive ? t.foreground : t.dim)
                            .truncate()
                            .child(seat.logicalId),
                        )
                        .child(
                          div()
                            .text_size(12)
                            .text_color(seat.parked ? t.working : t.muted)
                            .truncate()
                            .child(seat.parked ? "◌ parked with baton" : `${seat.runtime} · ${status}`),
                        ),
                    ),
                  ),
              )
              .when(!rail && typeof seat.contextPercent === "number", (el) =>
                el.child(
                  div()
                    .px(6)
                    .py(2)
                    .rounded(5)
                    .bg(t.background)
                    .text_size(11)
                    .font_medium()
                    .text_color(seat.contextPercent >= 80 ? t.blocked : t.dim)
                    .child(`${Math.round(seat.contextPercent)}%`),
                ),
              ),
          );
        }
      }
    }

    const showSpaces = opts.show_herdr_spaces !== false && !rail;
    const spaceList = showSpaces ? (spaces() || []) : [];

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
          .child(div().text_size(12).font_bold().text_color(t.muted).child(rail ? "RIGS" : "FLEET"))
          .when(!rail, (el) =>
            el.child(div().text_size(12).text_color(t.dim).child(`${rigs.length} ${rigs.length === 1 ? "rig" : "rigs"}`)),
          ),
      )
      .child(
        v_flex()
          .id("openrig-fleet-scroll")
          .flex_1()
          .overflow_y_scrollbar()
          .p(8)
          .gap(4)
          .when(rigRows.length === 0, (el) =>
            el.child(
              div()
                .p(12)
                .text_size(13)
                .text_color(t.dim)
                .child(snap.connected ? "No rigs yet. Click + New Rig to launch." : "Connecting to OpenRig daemon…"),
            ),
          )
          .children(rigRows)
          .when(spaceList.length > 0, (el) =>
            el
              .child(
                div()
                  .mt(14)
                  .mb(4)
                  .px(10)
                  .text_size(11)
                  .font_bold()
                  .text_color(t.muted)
                  .child("HERDR SPACES"),
              )
              .children(
                spaceList.map((sp) =>
                  h_flex()
                    .id(`space-${sp.id}`)
                    .px(10)
                    .h(34)
                    .gap(8)
                    .items_center()
                    .justify_between()
                    .rounded(7)
                    .bg(sp.active ? t.raised : t.chrome)
                    .hover((s) => s.bg(t.hover))
                    .on_click(() => {
                      run("space.select", { id: sp.id });
                      run("layout.select", { stack: "openrig-stage", child: "openrig-tabs" });
                    })
                    .child(div().text_size(14).text_color(sp.active ? t.foreground : t.muted).truncate().child(sp.name))
                    .child(div().text_size(12).text_color(t.dim).child(sp.machine || "local")),
                ),
              ),
          ),
      );
  }
}
