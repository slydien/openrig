// OpenRig Mission Pulse Stage Board:
// Modern 2-column Mission Control overview with live stat cards and six lanes:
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
  }
}

export default class OpenRigPulse extends View {
  renderStat(id, label, value, accent, t) {
    return v_flex()
      .id(`stat-${id}`)
      .flex_1()
      .p(14)
      .gap(4)
      .rounded(10)
      .bg(t.surface)
      .border(1)
      .border_color(t.border)
      .child(div().text_size(12).font_semibold().text_color(t.muted).child(label))
      .child(div().text_size(24).font_bold().text_color(accent).child(String(value)));
  }

  renderLane(id, icon, title, color, cards, t) {
    return v_flex()
      .id(`lane-${id}`)
      .flex_1()
      .bg(t.surface)
      .border(1)
      .border_color(t.border)
      .rounded(10)
      .p(14)
      .gap(10)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .child(div().text_size(14).text_color(color).child(icon))
              .child(div().text_size(13).font_bold().text_color(t.foreground).child(title)),
          )
          .child(div().px(7).py(2).rounded(5).bg(t.background).text_size(12).text_color(t.dim).child(String(cards.length))),
      )
      .when(cards.length === 0, (el) =>
        el.child(div().py(6).text_size(13).text_color(t.dim).child("All quiet")),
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
    const readySeats = seats.filter((s) => s.alive && !["working", "busy", "blocked", "done"].includes(s.status));
    // Queue rows waiting to be picked up (the daemon's field is `state`), newest first.
    const upNext = queue
      .filter((q) => q && q.state === "pending")
      .sort((a, b) => String(b.tsCreated || "").localeCompare(String(a.tsCreated || "")))
      .slice(0, 8);

    const card = (id, title, sub, badge, onClick) =>
      h_flex()
        .id(id)
        .p(11)
        .gap(10)
        .items_center()
        .justify_between()
        .rounded(8)
        .bg(t.background)
        .border(1)
        .border_color(t.border)
        .hover((s) => s.bg(t.hover).border_color(t.accent))
        .on_click(onClick)
        .child(
          v_flex()
            .flex_1()
            .overflow_hidden()
            .gap(3)
            .child(div().text_size(14).font_semibold().text_color(t.foreground).truncate().child(title))
            .when(Boolean(sub), (el) =>
              el.child(div().text_size(12).text_color(t.muted).truncate().child(sub)),
            ),
        )
        .when(Boolean(badge), (el) =>
          el.child(div().px(8).py(3).rounded(6).bg(t.raised).text_size(12).text_color(t.muted).child(badge)),
        );

    return v_flex()
      .id("openrig-pulse-root")
      .size_full()
      .bg(t.canvas)
      .overflow_y_scrollbar()
      .p(20)
      .gap(16)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(
            v_flex()
              .gap(4)
              .child(div().text_size(20).font_bold().text_color(t.foreground).child("Mission Pulse"))
              .child(
                div()
                  .text_size(13)
                  .text_color(t.muted)
                  .child(
                    snap.connected
                      ? "Click any agent to open its live terminal full-size right here."
                      : snap.error || "Waiting for OpenRig daemon…",
                  ),
              ),
          )
          .child(
            h_flex()
              .gap(8)
              .child(
                div()
                  .id("pulse-open-explorer")
                  .px(12)
                  .h(34)
                  .flex()
                  .items_center()
                  .rounded(7)
                  .bg(t.surface)
                  .border(1)
                  .border_color(t.border)
                  .text_color(t.foreground)
                  .text_size(13)
                  .font_medium()
                  .hover((s) => s.bg(t.hover))
                  .on_click(() => run("layout.select", { stack: "openrig-stage", child: "openrig-explorer" }))
                  .child("Browse Specs"),
              )
              .child(
                div()
                  .id("pulse-open-launcher")
                  .px(14)
                  .h(34)
                  .flex()
                  .items_center()
                  .rounded(7)
                  .bg(t.solid)
                  .text_color(t.solid_foreground)
                  .text_size(13)
                  .font_semibold()
                  .hover((s) => s.bg(t.accent))
                  .on_click(() => openOverlay({ mod: "openrig-launcher", kind: "dialog", width: 580, height: 480 }))
                  .child("+ Launch Rig"),
              ),
          ),
      )
      .child(
        h_flex()
          .gap(12)
          .child(this.renderStat("rigs", "Rigs", (snap.rigs || []).length, t.foreground, t))
          .child(this.renderStat("live", "Live Agents", seats.filter((s) => s.alive).length, t.done, t))
          .child(this.renderStat("needs", "Needs You", needsYou.length, needsYou.length > 0 ? t.blocked : t.foreground, t))
          .child(this.renderStat("queue", "Queued", upNext.length, t.working, t)),
      )
      .child(
        h_flex()
          .gap(14)
          .items_start()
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
              "now",
              "●",
              "WORKING NOW",
              t.working,
              workingSeats.map((s) =>
                card(
                  `now-${s.sessionName}`,
                  `${s.logicalId} @ ${s.rigName}`,
                  `${s.runtime}${s.model ? ` · ${s.model}` : ""}`,
                  typeof s.contextPercent === "number" ? `${Math.round(s.contextPercent)}%` : "working",
                  () => {
                    setShared("openrig.selectedSeat", s.sessionName);
                    openSeatInStage(s);
                  },
                ),
              ),
              t,
            ),
          ),
      )
      .child(
        h_flex()
          .gap(14)
          .items_start()
          .child(
            this.renderLane(
              "done",
              "✓",
              "READY / FINISHED",
              t.done,
              [...doneSeats, ...readySeats].map((s) =>
                card(
                  `done-${s.sessionName}`,
                  `${s.logicalId} @ ${s.rigName}`,
                  `${s.runtime}${s.model ? ` · ${s.model}` : ""}`,
                  s.status || "ready",
                  () => {
                    setShared("openrig.selectedSeat", s.sessionName);
                    openSeatInStage(s);
                  },
                ),
              ),
              t,
            ),
          )
          .child(
            this.renderLane(
              "blocked",
              "⧗",
              "BLOCKED & PARKED",
              t.blocked,
              [
                ...blockedSeats.map((s) =>
                  card(
                    `blk-${s.sessionName}`,
                    `${s.logicalId} @ ${s.rigName}`,
                    `${s.runtime}${s.model ? ` · ${s.model}` : ""}`,
                    "blocked",
                    () => {
                      setShared("openrig.selectedSeat", s.sessionName);
                      openSeatInStage(s);
                    },
                  ),
                ),
                ...parked.slice(0, 6).map((p, i) => {
                  const seat = seatByName.get(p.seat || p.sessionName);
                  return card(
                    `pk-${i}`,
                    p.seat || p.sessionName || "Parked seat",
                    p.reason || p.summary || "Holding active baton",
                    "parked",
                    () => {
                      if (seat) {
                        setShared("openrig.selectedSeat", seat.sessionName);
                        openSeatInStage(seat);
                      }
                    },
                  );
                }),
              ],
              t,
            ),
          ),
      )
      .child(
        this.renderLane(
          "up-next",
          "○",
          "UP NEXT IN QUEUE",
          t.muted,
          upNext.map((q, i) =>
            card(
              `q-${q.qitemId || i}`,
              q.summary || String(q.body || "").split("\n")[0] || q.qitemId || "Queued item",
              `→ ${q.destinationSession || "?"}`,
              q.state || "pending",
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
