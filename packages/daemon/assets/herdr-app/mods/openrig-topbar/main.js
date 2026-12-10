// OpenRig Mission Control top bar & single daemon polling hub.
// Polls the selected local or remote OpenRig daemon, publishes `openrig.state`
// and `openrig.conn` to shared state, drives Dock badge / window title / alerts,
// and provides crisp top-level navigation across Pulse, Explorer, Active Seat, and Terminals.
import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import {
  checking,
  focused,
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
import { closeKernelPopup, popupOpen, showKernelPopup, stepSeat } from "./kernel-popup.js";
import {
  addMissingSeatPanes,
  closeEndedSeatPanes,
  ensureRigSpace,
  findRigSpace,
  loadAskedPanes,
  missingSeats,
  recordRigSpace,
  saveAskedPanes,
  syncRigSpaceName,
} from "./rig-space.js";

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
    this.userChoseMachine = false;
    this.lastAlertIds = new Set();
    this.lastBadge = null;
    this.lastTitle = null;
    this.lastRefreshToken = 0;
    this.lastFocusKey = null;
    this.lastOpenSpaceNonce = 0;
    this.openingSpaces = new Set();
    this.renamedSpaces = new Set();
    this.addedPanes = loadAskedPanes();
    // Seat viewer pane → when its seat was first seen gone (closeEndedSeatPanes).
    this.endedSince = new Map();
    this.lastKernelRequestNonce = 0;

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
        else if (cmd === "operator") this.toggleKernelPopup();
        else if (cmd === "kernel-next") this.stepKernelPopup(1, "tab.next");
        else if (cmd === "kernel-prev") this.stepKernelPopup(-1, "tab.prev");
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
        if (snap.connected) {
          this.syncRigSpaces(snap, conn, cx);
          // Never while a Space is being opened or filled: its new panes aren't recorded yet.
          if (this.openingSpaces.size === 0) closeEndedSeatPanes(snap, conn?.machine || null, this.endedSince);
          this.maybeAutoOpenRigSpaces(snap, conn, cx);
        }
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

  // Keeps open rig Spaces current: renames ones still called by the bare rig name (or unnamed) to
  // "<project> · <team>", and gives seats that came up after the Space was made a pane of their own.
  syncRigSpaces(snap, conn, cx) {
    const machine = conn?.machine || null;
    const hideLegacyTui = layoutOptions().hide_legacy_tui_seat !== false;
    for (const rig of snap.rigs || []) {
      const sp = rig && !this.openingSpaces.has(rig.id) ? findRigSpace(rig.name, machine) : null;
      if (!sp) continue;
      recordRigSpace(rig.name, machine, sp.id);
      syncRigSpaceName(sp, rig, this.renamedSpaces);
      if (missingSeats(sp, rig, { hideLegacyTui, machine, added: this.addedPanes }).length === 0) continue;
      this.openingSpaces.add(rig.id);
      cx.spawn(async (cx) => {
        try {
          await addMissingSeatPanes(sp, rig, machine, { hideLegacyTui, added: this.addedPanes });
        } finally {
          saveAskedPanes(this.addedPanes);
          this.openingSpaces.delete(rig.id);
          cx.notify();
        }
      });
    }
  }

  // cmd-k: the kernel agents' window (operator first), or closes it when it's open.
  toggleKernelPopup() {
    if (popupOpen()) {
      closeKernelPopup();
      return;
    }
    const snap = shared("openrig.state") || {};
    const res = showKernelPopup(snap, layoutOptions().hide_legacy_tui_seat !== false);
    if (!res.ok) {
      notify({
        title: "No kernel agents to show",
        body: res.error === "offline" ? "OpenRig daemon is offline." : "The kernel rig has no live agent terminals. Start or restore it first.",
        level: "warning",
      });
    }
  }

  // cmd-shift-] / cmd-shift-[: the next or previous kernel agent while the window is open; otherwise the key keeps
  // doing what Herdr does with it (`fallback`).
  stepKernelPopup(by, fallback) {
    const snap = shared("openrig.state") || {};
    const hide = layoutOptions().hide_legacy_tui_seat !== false;
    const seat = stepSeat(snap, hide, by);
    if (seat) showKernelPopup(snap, hide, seat);
    else run(fallback);
  }

  requestRigSpace(rig, conn, opts, cx) {
    if (!rig || this.openingSpaces.has(rig.id)) return;
    this.openingSpaces.add(rig.id);
    cx.spawn(async (cx) => {
      try {
        await ensureRigSpace(rig, conn, { ...opts, renamed: this.renamedSpaces, addedPanes: this.addedPanes });
      } finally {
        saveAskedPanes(this.addedPanes);
        this.openingSpaces.delete(rig.id);
        cx.notify();
      }
    });
  }

  maybeAutoOpenRigSpaces(snap, conn, cx) {
    const opts = layoutOptions();
    const hideLegacyTui = opts.hide_legacy_tui_seat !== false;
    const rawAuto = shared("openrig.autoOpenedSpaces");
    const autoOpened = Array.isArray(rawAuto) ? [...rawAuto] : [];
    const pending = shared("openrig.pendingAutoSpace") || null;
    const pendingFresh = Boolean(pending && Date.now() - Number(pending.at || 0) < 60_000);
    let autoChanged = false;

    for (const rig of snap.rigs || []) {
      if (!rig || this.openingSpaces.has(rig.id)) continue;
      const visible = (rig.seats || []).filter(
        (s) => !(hideLegacyTui && s.logicalId === "operator.human" && s.runtime === "terminal"),
      );
      if (visible.length === 0 || !visible.every((s) => s.alive && s.herdrAddress)) continue;

      const isPending = pendingFresh && (!pending.rigName || pending.rigName === rig.name);
      const isNewProjectRig = rig.name !== "kernel" && !autoOpened.includes(rig.id);
      if (!isPending && !isNewProjectRig) continue;

      if (!autoOpened.includes(rig.id)) {
        autoOpened.push(rig.id);
        autoChanged = true;
      }
      if (isPending) setShared("openrig.pendingAutoSpace", null);

      const existing = findRigSpace(rig.name, conn?.machine || null);
      if (existing && !isPending) continue;
      this.requestRigSpace(rig, conn, { focus: isPending, hideLegacyTui, interactive: false }, cx);
    }

    if (autoChanged) setShared("openrig.autoOpenedSpaces", autoOpened);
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
      const kernelReq = shared("openrig.kernelPopupRequest");
      if (kernelReq && Number(kernelReq.nonce || 0) > this.lastKernelRequestNonce) {
        this.lastKernelRequestNonce = Number(kernelReq.nonce);
        if (popupOpen()) {
          showKernelPopup(shared("openrig.state") || {}, layoutOptions().hide_legacy_tui_seat !== false, kernelReq.seat);
        }
      }
      const openReq = shared("openrig.openRigSpace");
      const reqNonce = Number(openReq?.nonce || 0);
      if (openReq && reqNonce > this.lastOpenSpaceNonce) {
        this.lastOpenSpaceNonce = reqNonce;
        const curSnap = shared("openrig.state") || {};
        const curConn = shared("openrig.conn") || {};
        const curOpts = layoutOptions();
        const targetRig = (curSnap.rigs || []).find(
          (r) => (openReq.rigId && r.id === openReq.rigId) || (openReq.rigName && r.name === openReq.rigName),
        );
        if (targetRig) {
          this.requestRigSpace(
            targetRig,
            curConn,
            {
              focus: openReq.focus !== false,
              hideLegacyTui: curOpts.hide_legacy_tui_seat !== false,
              seatLogicalId: openReq.seatLogicalId || null,
              interactive: true,
            },
            cx,
          );
        }
      }
    }

    const t = theme();
    const opts = layoutOptions();
    const hideLegacyTui = opts.hide_legacy_tui_seat !== false;
    const snap = shared("openrig.state") || {};
    const connected = Boolean(snap.connected);
    const needsCount = snap.attentionCount || (snap.needsYou || []).length || 0;
    const visibleSeats = (snap.seats || []).filter((s) => !(hideLegacyTui && s.logicalId === "operator.human" && s.runtime === "terminal"));
    const seatCount = visibleSeats.length;
    const liveSeats = visibleSeats.filter((s) => s.alive).length;
    const machine = this.selectedMachine();
    const tree = layout();
    const stageActive = findNode(tree, "openrig-stage")?.active || "openrig-pulse";
    const drawerHidden = Boolean(findNode(tree, "openrig-drawer")?.hidden);
    const dockedHeader = findNode(tree, "openrig-seat-stage-header");
    const dockedBody = findNode(tree, "openrig-seat-stage-body");
    const dockedTerm = dockedBody?.content?.terminal || null;
    const dockedTitle = dockedHeader?.content?.props?.title || null;

    // When the user switches space/tab via Herdr keybinds (alt-1..9, cmd-t, ctrl-tab, etc.)
    // while viewing Pulse or Explorer, surface the active Terminals stack child automatically.
    if (!checking()) {
      const f = focused();
      const focusKey = f?.space && f?.tab ? `${f.space}:${f.tab}` : null;
      if (focusKey && this.lastFocusKey && focusKey !== this.lastFocusKey && stageActive !== "openrig-tabs") {
        run("layout.select", { stack: "openrig-stage", child: "openrig-tabs" });
      }
      if (focusKey) this.lastFocusKey = focusKey;
    }

    if (!checking() && dockedTerm) {
      const liveSet = new Set((terminals() || []).filter((tm) => tm?.state === "live").map((tm) => tm.address));
      if (liveSet.size > 0 && !liveSet.has(dockedTerm)) {
        const cloned = JSON.parse(JSON.stringify(tree));
        const hdr = findNode(cloned, "openrig-seat-stage-header");
        const body = findNode(cloned, "openrig-seat-stage-body");
        if (hdr) hdr.content = { mod: "openrig-seat-header", props: { docked: true } };
        if (body) body.content = { mod: "openrig-pulse" };
        run("layout.set", { layout: cloned });
      }
    }

    const navPill = (id, label, active, onClick) =>
      div()
        .id(id)
        .px(12)
        .h(30)
        .flex()
        .items_center()
        .rounded(7)
        .text_size(14)
        .font_semibold()
        .bg(active ? t.selected : t.chrome)
        .text_color(active ? t.foreground : t.muted)
        .hover((s) => s.bg(active ? t.selected : t.hover).text_color(t.foreground))
        .on_click(onClick)
        .child(label);

    return h_flex()
      .id("openrig-topbar-root")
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
          .gap(10)
          .items_center()
          .child(
            div()
              .id("openrig-brand")
              .px(10)
              .h(30)
              .flex()
              .items_center()
              .gap(8)
              .rounded(7)
              .bg(t.raised)
              .hover((s) => s.bg(t.hover))
              .on_click(() => {
                if (!connected) openOverlay({ mod: "openrig-crash-cart", kind: "dialog", width: 520, height: 320 });
                else run("layout.select", { stack: "openrig-stage", child: "openrig-pulse" });
              })
              .child(div().w(9).h(9).rounded(5).bg(connected ? t.done : t.blocked))
              .child(div().text_size(14).font_bold().text_color(t.foreground).child("OpenRig")),
          )
          .child(
            h_flex()
              .p(2)
              .gap(3)
              .rounded(8)
              .bg(t.background)
              .border(1)
              .border_color(t.border)
              .child(
                navPill("stage-pulse", "Pulse", stageActive === "openrig-pulse", () =>
                  run("layout.select", { stack: "openrig-stage", child: "openrig-pulse" }),
                ),
              )
              .child(
                navPill("stage-explorer", "Explorer", stageActive === "openrig-explorer", () =>
                  run("layout.select", { stack: "openrig-stage", child: "openrig-explorer" }),
                ),
              )
              .when(Boolean(dockedTerm), (el) =>
                el.child(
                  navPill("stage-seat", dockedTitle || "Seat", stageActive === "openrig-seat-view", () => {
                    run("layout.select", { stack: "openrig-stage", child: "openrig-seat-view" });
                    run("pane.focus", { terminal: dockedTerm });
                  }),
                ),
              )
              .child(
                navPill("stage-tabs", "Terminals", stageActive === "openrig-tabs", () =>
                  run("layout.select", { stack: "openrig-stage", child: "openrig-tabs" }),
                ),
              ),
          )
          .child(
            div()
              .px(8)
              .py(3)
              .rounded(6)
              .bg(t.background)
              .text_size(12)
              .text_color(connected ? t.muted : t.blocked)
              .child(connected ? `${liveSeats}/${seatCount} agents live` : "daemon offline"),
          ),
      )
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .when(needsCount > 0, (el) =>
            el.child(
              div()
                .id("topbar-needs-you")
                .px(10)
                .h(30)
                .flex()
                .items_center()
                .gap(6)
                .rounded(7)
                .bg(t.blocked)
                .text_color(t.solid_foreground || t.foreground)
                .text_size(13)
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
                .px(10)
                .h(30)
                .flex()
                .items_center()
                .rounded(7)
                .bg(t.blocked)
                .text_color(t.solid_foreground || t.foreground)
                .text_size(13)
                .font_semibold()
                .on_click(() => openOverlay({ mod: "openrig-crash-cart", kind: "dialog", width: 520, height: 320 }))
                .child("Recover daemon"),
            ),
          )
          .child(
            div()
              .id("topbar-machine")
              .px(10)
              .h(30)
              .flex()
              .items_center()
              .rounded(7)
              .bg(t.background)
              .border(1)
              .border_color(t.border)
              .text_size(13)
              .text_color(t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => this.cycleMachine(cx))
              .child(machine ? `host · ${machine}` : "host · local"),
          )
          .child(
            div()
              .id("topbar-launch")
              .px(12)
              .h(30)
              .flex()
              .items_center()
              .rounded(7)
              .text_size(13)
              .font_bold()
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .hover((s) => s.bg(t.accent))
              .on_click(() => openOverlay({ mod: "openrig-launcher", kind: "dialog", width: 580, height: 480 }))
              .child("+ New Rig"),
          )
          .child(
            div()
              .id("topbar-drawer-toggle")
              .px(10)
              .h(30)
              .flex()
              .items_center()
              .rounded(7)
              .text_size(13)
              .font_medium()
              .bg(drawerHidden ? t.chrome : t.selected)
              .text_color(drawerHidden ? t.muted : t.foreground)
              .border(1)
              .border_color(t.border)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => run("layout.toggle", { id: "openrig-drawer" }))
              .child(drawerHidden ? "Show Drawer" : "Drawer"),
          ),
      );
  }
}
