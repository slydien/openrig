// OpenRig Pulse & Missions Stage Board:
// Six live lanes modeled directly on OpenRig's Mission Control grammar:
//   ▲ NEEDS YOU | ◌ PARKED WITH BATON | ⧗ BLOCKED | ● NOW | ✓ JUST FINISHED | ○ UP NEXT
import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { layout, layoutOptions, openOverlay, run, setShared, shared, theme } from "herdr";

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children || []) {
    const hit = findNode(child, id);
    if (hit) return hit;
  }
  return null;
}

function openSeatWindow(seat) {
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

export default class OpenRigPulse extends View {
  renderLane(id, icon, title, color, cards, t) {
    return v_flex()
      .id(`lane-${id}`)
      .bg(t.surface)
      .border(1)
      .border_color(t.border)
      .rounded(8)
      .p(12)
      .gap(8)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(div().text_size(12).text_color(color).child(icon))
              .child(div().text_size(12).font_semibold().text_color(t.foreground).child(title)),
          )
          .child(div().text_size(11).text_color(t.dim).child(String(cards.length))),
      )
      .when(cards.length === 0, (el) =>
        el.child(div().text_size(11).text_color(t.dim).child("None")),
      )
      .children(cards);
  }

  render() {
    const t = theme();
    const opts = layoutOptions();
    const hideLegacyTui = opts.hide_legacy_tui_seat !== false;
    const snap = shared("openrig.state") || {};
    const seats = (snap.seats || []).filter((s) => !(hideLegacyTui && s.logicalId === "operator.human" && s.runtime === "terminal"));
    const seatByName = new Map(seats.map((s) => [s.sessionName, s]));
    const needsYou = snap.needsYou || [];
    const parked = snap.parked || [];
    const queue = snap.queue || [];

    const workingSeats = seats.filter((s) => s.status === "working" || s.status === "busy");
    const blockedSeats = seats.filter((s) => s.status === "blocked");
    const doneSeats = seats.filter((s) => s.status === "done");
    const upNext = queue.filter((q) => ["queued", "pending", "open", "ready"].includes(String(q.status || "").toLowerCase())).slice(0, 8);

    const card = (id, title, sub, badge, onClick) =>
      h_flex()
        .id(id)
        .p(8)
        .gap(8)
        .items_center()
        .justify_between()
        .rounded(6)
        .bg(t.background)
        .border(1)
        .border_color(t.border)
        .hover((s) => s.bg(t.hover))
        .on_click(onClick)
        .child(
          v_flex()
            .flex_1()
            .overflow_hidden()
            .gap(2)
            .child(div().text_size(12).font_medium().text_color(t.foreground).truncate().child(title))
            .when(Boolean(sub), (el) =>
              el.child(div().text_size(11).text_color(t.muted).truncate().child(sub)),
            ),
        )
        .when(Boolean(badge), (el) =>
          el.child(div().px(6).py(2).rounded(4).bg(t.raised).text_size(10).text_color(t.muted).child(badge)),
        );

    return v_flex()
      .id("openrig-pulse-root")
      .size_full()
      .bg(t.canvas)
      .overflow_y_scrollbar()
      .p(16)
      .gap(12)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(
            v_flex()
              .gap(2)
              .child(div().text_size(16).font_semibold().text_color(t.foreground).child("Mission Pulse"))
              .child(
                div()
                  .text_size(12)
                  .text_color(t.muted)
                  .child(
                    snap.connected
                      ? `${(snap.rigs || []).length} rigs · ${seats.length} seats · ${needsYou.length} needs you`
                      : snap.error || "Waiting for OpenRig daemon…",
                  ),
              ),
          )
          .child(
            h_flex()
              .gap(6)
              .child(
                div()
                  .id("pulse-open-launcher")
                  .px(10)
                  .h(28)
                  .flex()
                  .items_center()
                  .rounded(6)
                  .bg(t.solid)
                  .text_color(t.solid_foreground)
                  .text_size(12)
                  .font_medium()
                  .on_click(() => openOverlay({ mod: "openrig-launcher", kind: "dialog", width: 520, height: 420 }))
                  .child("Launch Rig"),
              ),
          ),
      )
      .child(
        this.renderLane(
          "needs-you",
          "▲",
          "NEEDS YOU",
          t.blocked,
          needsYou.slice(0, 8).map((item, i) =>
            card(
              `ny-${i}`,
              item.title || item.summary || item.question || "Escalation",
              item.seat || item.sender || item.kind || "",
              item.kind || "triage",
              () => {
                if (item.seat) setShared("openrig.selectedSeat", item.seat);
                run("layout.show", { id: "openrig-drawer" });
                run("layout.select", { stack: "openrig-drawer", child: "openrig-inbox" });
              },
            ),
          ),
          t,
        ),
      )
      .child(
        this.renderLane(
          "parked",
          "◌",
          "PARKED WITH BATON",
          t.working,
          parked.slice(0, 6).map((p, i) => {
            const seat = seatByName.get(p.seat || p.sessionName);
            return card(
              `pk-${i}`,
              p.seat || p.sessionName || "Parked seat",
              p.reason || p.summary || "Holding active baton",
              seat?.runtime || "baton",
              () => {
                if (seat) {
                  setShared("openrig.selectedSeat", seat.sessionName);
                  openSeatWindow(seat);
                }
              },
            );
          }),
          t,
        ),
      )
      .child(
        this.renderLane(
          "blocked",
          "⧗",
          "BLOCKED",
          t.blocked,
          blockedSeats.map((s) =>
            card(
              `blk-${s.sessionName}`,
              `${s.logicalId} @ ${s.rigName}`,
              `${s.runtime}${s.model ? ` · ${s.model}` : ""}`,
              "blocked",
              () => {
                setShared("openrig.selectedSeat", s.sessionName);
                openSeatWindow(s);
              },
            ),
          ),
          t,
        ),
      )
      .child(
        this.renderLane(
          "now",
          "●",
          "NOW",
          t.working,
          workingSeats.map((s) =>
            card(
              `now-${s.sessionName}`,
              `${s.logicalId} @ ${s.rigName}`,
              `${s.runtime}${s.model ? ` · ${s.model}` : ""}`,
              typeof s.contextPercent === "number" ? `${Math.round(s.contextPercent)}% ctx` : "working",
              () => {
                setShared("openrig.selectedSeat", s.sessionName);
                openSeatWindow(s);
              },
            ),
          ),
          t,
        ),
      )
      .child(
        this.renderLane(
          "done",
          "✓",
          "JUST FINISHED",
          t.done,
          doneSeats.map((s) =>
            card(
              `done-${s.sessionName}`,
              `${s.logicalId} @ ${s.rigName}`,
              `${s.runtime}${s.model ? ` · ${s.model}` : ""}`,
              "done",
              () => {
                setShared("openrig.selectedSeat", s.sessionName);
                openSeatWindow(s);
              },
            ),
          ),
          t,
        ),
      )
      .child(
        this.renderLane(
          "up-next",
          "○",
          "UP NEXT",
          t.muted,
          upNext.map((q, i) =>
            card(
              `q-${q.id || i}`,
              q.title || q.subject || q.id || "Queued item",
              q.assignee || q.to || q.rigName || "",
              q.status || "queued",
              () => {
                run("layout.show", { id: "openrig-drawer" });
                run("layout.select", { stack: "openrig-drawer", child: "openrig-queue" });
              },
            ),
          ),
          t,
        ),
      );
  }
}
