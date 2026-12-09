// OpenRig Mission Control top bar & single daemon polling hub.
// Polls the selected local or remote OpenRig daemon, publishes `openrig.state`
// and `openrig.conn` to shared state, drives Dock badge / window title / alerts,
// and lets the operator switch stage views, machines, or open the launcher.
import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import {
  checking,
  layout,
  layoutOptions,
  machines,
  nextCommand,
  notify,
  openOverlay,
  playSound,
  run,
  setBadge,
  setShared,
  setWindowTitle,
  shared,
  terminals,
  theme,
  window,
} from "herdr";
import { discoverConnection, fetchMissionSnapshot } from "./bridge.js";

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children || []) {
    const hit = findNode(child, id);
    if (hit) return hit;
  }
  return null;
}

export default class OpenRigTopbar extends View {
  init(_props, cx) {
    this.polling = false;
    this.wasHidden = false;
    this.lastAlertIds = new Set();
    this.lastBadge = null;
    this.lastTitle = null;
    this.lastRefreshToken = 0;

    if (checking()) return;

    cx.timer.every(3000, (cx) => {
      if (window()?.visible === false) {
        this.wasHidden = true;
        return;
      }
      this.poll(cx);
    });

    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "refresh") this.poll(cx);
        cx.notify();
      }
    });

    this.poll(cx);
  }

  selectedMachine() {
    const m = shared("openrig.machine");
    return typeof m === "string" && m.length > 0 ? m : null;
  }

  poll(cx) {
    if (this.polling) return;
    this.polling = true;
    const machine = this.selectedMachine();
    const overrideUrl = typeof shared("openrig.url") === "string" ? shared("openrig.url") : null;
    cx.spawn(async (cx) => {
      try {
        let activeMachine = machine;
        let conn = await discoverConnection(activeMachine, overrideUrl);
        let snap = await fetchMissionSnapshot(conn);
        // If local daemon isn't running and no host was explicitly chosen yet, auto-discover
        // any connected remote herdr-core machine running an OpenRig daemon (e.g. ai-dev).
        if (!snap.connected && !activeMachine && !overrideUrl && !this.userChoseMachine) {
          const remotes = (machines() || []).filter((m) => m && m.name && m.layout !== "unavailable");
          for (const rem of remotes) {
            const remConn = await discoverConnection(rem.name, null);
            const remSnap = await fetchMissionSnapshot(remConn);
            if (remSnap.connected) {
              activeMachine = rem.name;
              conn = remConn;
              snap = remSnap;
              setShared("openrig.machine", rem.name);
              break;
            }
          }
        }
        setShared("openrig.conn", conn);
        setShared("openrig.state", snap);
        this.syncSignals(snap);
      } catch (err) {
        setShared("openrig.state", {
          connected: false,
          error: String(err?.message || err || "poll error"),
          fetchedAt: Date.now(),
          rigs: [],
          seats: [],
          needsYou: [],
          parked: [],
          queue: [],
          pulse: null,
          attentionCount: 0,
        });
      } finally {
        this.polling = false;
        cx.notify();
      }
    });
  }

  syncSignals(snap) {
    const count = snap.connected ? (snap.attentionCount || snap.needsYou?.length || 0) : 0;
    const badge = count > 0 ? String(count) : null;
    if (badge !== this.lastBadge) {
      this.lastBadge = badge;
      setBadge(badge);
    }

    const rigCount = snap.rigs?.length || 0;
    const title = snap.connected
      ? count > 0
        ? `OpenRig (${count} needs you) · ${rigCount} rigs`
        : `OpenRig · ${rigCount} rigs`
      : "OpenRig (disconnected)";
    if (title !== this.lastTitle) {
      this.lastTitle = title;
      setWindowTitle(title);
    }

    const opts = layoutOptions();
    const soundEnabled = opts.sound_on_escalation !== false;
    const currentIds = new Set();
    let hasNewEscalation = false;
    let firstNew = null;
    for (const item of snap.needsYou || []) {
      const id = String(item.id || item.askId || item.qitemId || item.title || "");
      if (!id) continue;
      currentIds.add(id);
      if (this.lastAlertIds.size > 0 && !this.lastAlertIds.has(id)) {
        hasNewEscalation = true;
        if (!firstNew) firstNew = item;
      }
    }
    this.lastAlertIds = currentIds;
    if (hasNewEscalation && firstNew) {
      if (soundEnabled) playSound("blocked");
      notify({
        title: firstNew.seat ? `Needs you · ${firstNew.seat}` : "OpenRig needs you",
        body: firstNew.summary || firstNew.question || firstNew.title || "Escalation waiting in Inbox",
        level: "warning",
        action: { name: "layout.select", args: { stack: "openrig-drawer", child: "openrig-inbox" } },
      });
    }
  }

  cycleMachine(cx) {
    this.userChoseMachine = true;
    const available = [null, ...(machines() || []).filter((m) => m && m.name && m.layout !== "unavailable").map((m) => m.name)];
    const cur = this.selectedMachine();
    const idx = available.indexOf(cur);
    const next = available[(idx + 1) % available.length] ?? null;
    setShared("openrig.machine", next || "");
    this.poll(cx);
  }

  render(cx) {
    if (!checking()) {
      const visible = window()?.visible !== false;
      if (this.wasHidden && visible) {
        this.wasHidden = false;
        this.poll(cx);
      }
      const refreshToken = Number(shared("openrig.refresh") || 0);
      if (refreshToken > this.lastRefreshToken) {
        this.lastRefreshToken = refreshToken;
        this.poll(cx);
      }
    }

    const t = theme();
    const snap = shared("openrig.state") || {};
    const connected = Boolean(snap.connected);
    const needsCount = snap.attentionCount || (snap.needsYou || []).length || 0;
    const seatCount = (snap.seats || []).length;
    const liveSeats = (snap.seats || []).filter((s) => s.alive).length;
    const machine = this.selectedMachine();
    const stageActive = findNode(layout(), "openrig-stage")?.active || "openrig-pulse";
    const dockedHeader = findNode(layout(), "openrig-seat-stage-header");
    const dockedBody = findNode(layout(), "openrig-seat-stage-body");
    const dockedTerm = dockedBody?.content?.terminal || null;
    const dockedTitle = dockedHeader?.content?.props?.title || null;

    // Never leave a dead terminal referenced in the docked main stage.
    if (!checking() && dockedTerm) {
      const liveSet = new Set((terminals() || []).filter((tm) => tm?.state === "live").map((tm) => tm.address));
      if (liveSet.size > 0 && !liveSet.has(dockedTerm)) {
        const cloned = JSON.parse(JSON.stringify(layout()));
        const hdr = findNode(cloned, "openrig-seat-stage-header");
        const body = findNode(cloned, "openrig-seat-stage-body");
        if (hdr) hdr.content = { mod: "openrig-seat-header", props: { docked: true } };
        if (body) body.content = { mod: "openrig-pulse" };
        run("layout.set", { layout: cloned });
      }
    }

    const pill = (id, label, active, onClick) =>
      div()
        .id(id)
        .px(10)
        .h(24)
        .flex()
        .items_center()
        .rounded(6)
        .text_size(12)
        .font_medium()
        .bg(active ? t.selected : t.chrome)
        .text_color(active ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover))
        .on_click(onClick)
        .child(label);

    return h_flex()
      .id("openrig-topbar-root")
      .size_full()
      .px(12)
      .gap(8)
      .items_center()
      .justify_between()
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(
            div()
              .id("openrig-brand")
              .px(8)
              .h(24)
              .flex()
              .items_center()
              .gap(6)
              .rounded(6)
              .bg(t.raised)
              .on_click(() => {
                if (!connected) openOverlay({ mod: "openrig-crash-cart", kind: "dialog", width: 460, height: 280 });
              })
              .child(
                div()
                  .w(8)
                  .h(8)
                  .rounded(4)
                  .bg(connected ? t.done : t.blocked),
              )
              .child(
                div()
                  .text_size(12)
                  .font_semibold()
                  .text_color(t.foreground)
                  .child("OpenRig"),
              ),
          )
          .child(
            pill("stage-pulse", "Pulse", stageActive === "openrig-pulse", () =>
              run("layout.select", { stack: "openrig-stage", child: "openrig-pulse" }),
            ),
          )
          .child(
            pill("stage-explorer", "Explorer", stageActive === "openrig-explorer", () =>
              run("layout.select", { stack: "openrig-stage", child: "openrig-explorer" }),
            ),
          )
          .when(Boolean(dockedTerm), (el) =>
            el.child(
              pill("stage-seat", dockedTitle || "Seat", stageActive === "openrig-seat-view", () => {
                run("layout.select", { stack: "openrig-stage", child: "openrig-seat-view" });
                run("pane.focus", { terminal: dockedTerm });
              }),
            ),
          )
          .child(
            pill("stage-tabs", "Terminals", stageActive === "openrig-tabs", () =>
              run("layout.select", { stack: "openrig-stage", child: "openrig-tabs" }),
            ),
          )
          .child(
            div()
              .text_size(11)
              .text_color(t.dim)
              .child(connected ? `${liveSeats}/${seatCount} live` : "offline"),
          ),
      )
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .when(needsCount > 0, (el) =>
            el.child(
              div()
                .id("topbar-needs-you")
                .px(8)
                .h(24)
                .flex()
                .items_center()
                .gap(5)
                .rounded(6)
                .bg(t.blocked)
                .text_color(t.solid_foreground || t.foreground)
                .text_size(11)
                .font_semibold()
                .on_click(() => {
                  run("layout.show", { id: "openrig-drawer" });
                  run("layout.select", { stack: "openrig-drawer", child: "openrig-inbox" });
                })
                .child(`▲ ${needsCount} needs you`),
            ),
          )
          .when(!connected, (el) =>
            el.child(
              div()
                .id("topbar-crash-cart")
                .px(8)
                .h(24)
                .flex()
                .items_center()
                .rounded(6)
                .bg(t.blocked)
                .text_color(t.solid_foreground || t.foreground)
                .text_size(11)
                .font_semibold()
                .on_click(() => openOverlay({ mod: "openrig-crash-cart", kind: "dialog", width: 460, height: 280 }))
                .child("Recover daemon"),
            ),
          )
          .child(
            pill("topbar-machine", machine ? `host: ${machine}` : "host: local", false, (_e, cx) =>
              this.cycleMachine(cx),
            ),
          )
          .child(
            div()
              .id("topbar-launch")
              .px(10)
              .h(24)
              .flex()
              .items_center()
              .rounded(6)
              .text_size(12)
              .font_medium()
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .hover((s) => s.bg(t.accent))
              .on_click(() => openOverlay({ mod: "openrig-launcher", kind: "dialog", width: 520, height: 420 }))
              .child("+ Rig"),
          )
          .child(
            pill("topbar-drawer-toggle", "Drawer", false, () =>
              run("layout.toggle", { id: "openrig-drawer" }),
            ),
          ),
      );
  }
}
