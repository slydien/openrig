// Fuzzy Space Switcher: jump to any Herdr Space (or open a running OpenRig rig's Space)
// with subsequence fuzzy matching across name, branch, machine, and folder.
import { View, div } from "gpui-kit";
import { Input, InputState, h_flex, v_flex } from "gpui-base";
import { checking, closeOverlay, props, run, setShared, shared, spaces, theme } from "herdr";

function fuzzyScore(query, target) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return 1;
  const text = String(target || "").toLowerCase();
  if (!text) return 0;

  let score = 0;
  let qi = 0;
  let prevMatch = -2;
  for (let ti = 0; ti < text.length && qi < q.length; ti++) {
    if (text[ti] === q[qi]) {
      score += 10;
      if (ti === 0) score += 20;
      else if (/[\s\-_/.@:]/.test(text[ti - 1])) score += 14;
      if (ti === prevMatch + 1) score += 12;
      prevMatch = ti;
      qi++;
    }
  }
  if (qi < q.length) return 0;
  if (text.startsWith(q)) score += 40;
  else if (text.includes(q)) score += 20;
  return score - Math.min(text.length, 60) * 0.05;
}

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

// A rig's Space: the one the top bar recorded for the rig (shared "openrig.rigSpaces", by Space id, so renaming the
// Space or its tab doesn't matter), else one holding a tab named after the rig, or (as before) a Space named after
// it. Same rule as openrig-topbar/rig-space.js (mods can't import each other).
function isRigSpace(sp, rigName, machine) {
  if (!sp || !rigName || (sp.machine || null) !== (machine || null)) return false;
  const recorded = (shared("openrig.rigSpaces") || {})[`${machine || ""}|${rigName}`];
  if (recorded && (spaces() || []).some((x) => x && x.id === recorded)) return recorded === sp.id;
  if ((sp.tabs || []).some((tb) => tb && tb.named && tb.name === rigName)) return true;
  return Boolean(sp.named && sp.name === rigName);
}

export default class OpenRigSpacePicker extends View {
  init(_props, cx) {
    this.query = "";
    this.selected = 0;
    this.handle = cx.focus_handle();
    this.input = InputState.new({ placeholder: "Fuzzy-find a space or rig…" });
    if (checking()) return;

    this.input.on("change", (_e, cx) => {
      this.query = this.input.value();
      this.selected = 0;
      cx.notify();
    });
    this.input.on("submit", () => {
      const items = this.entries();
      const pick = items[Math.min(this.selected, Math.max(0, items.length - 1))];
      if (pick) this.choose(pick);
    });
    this.input.focus();
    cx.timer.after(80, () => this.input.focus());
  }

  async close() {
    this.input?.release?.();
  }

  dismiss() {
    const id = (props() || {}).overlay;
    if (id) closeOverlay(id);
  }

  entries() {
    const openSpaces = spaces() || [];
    const snap = shared("openrig.state") || {};
    const connMachine = (shared("openrig.conn") || {}).machine || null;
    const q = this.query.trim();

    const items = [];
    for (const sp of openSpaces) {
      const paneCount = (sp.tabs || []).reduce((sum, tb) => sum + (tb.panes || 0), 0);
      const haystack = [sp.name, sp.branch, sp.machine || "local", sp.folder].filter(Boolean).join(" ");
      const nameScore = fuzzyScore(q, sp.name) * 1.5;
      const fullScore = fuzzyScore(q, haystack);
      const score = Math.max(nameScore, fullScore);
      if (q && score <= 0) continue;
      items.push({
        kind: "space",
        id: sp.id,
        name: sp.name || "Space",
        subtitle: [sp.branch, paneCount > 1 ? `${paneCount} panes` : null, sp.folder].filter(Boolean).join(" · "),
        machine: sp.machine || "local",
        status: sp.status || "idle",
        active: Boolean(sp.active),
        score,
        space: sp,
      });
    }

    // Also include running OpenRig rigs that do not currently have an open Space.
    for (const rig of snap.rigs || []) {
      const hasSpace = openSpaces.some((sp) => isRigSpace(sp, rig.name, connMachine));
      if (hasSpace) continue;
      const liveSeats = (rig.seats || []).filter((s) => s.alive && s.herdrAddress);
      if (liveSeats.length === 0) continue;
      const haystack = [rig.name, "rig", connMachine || "local", ...liveSeats.map((s) => s.logicalId)].join(" ");
      const score = Math.max(fuzzyScore(q, rig.name) * 1.3, fuzzyScore(q, haystack));
      if (q && score <= 0) continue;
      items.push({
        kind: "rig",
        id: `rig:${rig.id}`,
        name: rig.name,
        subtitle: `Open rig Space · ${liveSeats.length} live ${liveSeats.length === 1 ? "agent" : "agents"}`,
        machine: connMachine || "local",
        status: liveSeats.some((s) => s.status === "blocked")
          ? "blocked"
          : liveSeats.some((s) => s.status === "working")
            ? "working"
            : "idle",
        active: false,
        score: score - 1,
        rig,
      });
    }

    const urgency = (st) => (st === "blocked" ? 3 : st === "working" ? 2 : st === "done" ? 1 : 0);
    items.sort((a, b) => {
      if (q && b.score !== a.score) return b.score - a.score;
      if (a.kind !== b.kind) return a.kind === "space" ? -1 : 1;
      const uDiff = urgency(b.status) - urgency(a.status);
      if (uDiff !== 0) return uDiff;
      if (a.active !== b.active) return a.active ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    return items;
  }

  choose(entry) {
    this.dismiss();
    if (entry.kind === "space") {
      run("space.select", { id: entry.id });
      run("layout.select", { stack: "openrig-stage", child: "openrig-tabs" });
    } else if (entry.kind === "rig" && entry.rig) {
      setShared("openrig.openRigSpace", {
        rigId: entry.rig.id,
        rigName: entry.rig.name,
        focus: true,
        nonce: Date.now(),
      });
    }
  }

  render() {
    const t = theme();
    const items = this.entries();
    const selIdx = items.length > 0 ? Math.min(this.selected, items.length - 1) : 0;

    return v_flex()
      .id("openrig-space-picker-root")
      .size_full()
      .p(16)
      .gap(10)
      .bg(t.popover || t.surface)
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (k === "escape") {
          cx.stop_propagation();
          this.dismiss();
          return;
        }
        if (items.length === 0) return;
        if (k === "down" || (k === "n" && e.modifiers?.control) || (k === "tab" && !e.modifiers?.shift)) {
          this.selected = (selIdx + 1) % items.length;
          cx.stop_propagation();
          cx.notify();
        } else if (k === "up" || (k === "p" && e.modifiers?.control) || (k === "tab" && e.modifiers?.shift)) {
          this.selected = (selIdx - 1 + items.length) % items.length;
          cx.stop_propagation();
          cx.notify();
        } else if (k === "enter") {
          cx.stop_propagation();
          this.choose(items[selIdx]);
        }
      })
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(div().text_size(15).font_bold().text_color(t.foreground).child("Go to Space"))
          .child(
            div()
              .id("space-picker-esc")
              .px(7)
              .py(2)
              .rounded(5)
              .text_size(11)
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .cursor_pointer()
              .on_click(() => this.dismiss())
              .child("Esc"),
          ),
      )
      .child(
        Input.new(this.input)
          .px(10)
          .py(8)
          .rounded(8)
          .bg(t.background)
          .border(1)
          .border_color(t.accent)
          .text_color(t.foreground)
          .text_size(14),
      )
      .child(
        v_flex()
          .id("space-picker-list")
          .flex_1()
          .overflow_y_scrollbar()
          .gap(4)
          .when(items.length === 0, (empty) =>
            empty.child(
              div()
                .p(14)
                .text_size(13)
                .text_color(t.dim)
                .child(this.query ? `No space matches "${this.query}".` : "No spaces available."),
            ),
          )
          .children(
            items.map((item, idx) => {
              const isSel = idx === selIdx;
              const color = statusColor(item.status, t);
              const glyph = item.status === "working"
                ? div().w(14).text_size(13).text_color(color).frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90)
                : div().w(9).h(9).rounded(5).bg(color);

              return h_flex()
                .id(`sp-pick-${item.id}`)
                .px(10)
                .py(8)
                .gap(10)
                .items_center()
                .justify_between()
                .rounded(8)
                .bg(isSel ? t.selected : t.background)
                .border(1)
                .border_color(isSel ? t.accent : t.border)
                .hover((s) => s.bg(isSel ? t.selected : t.hover))
                .cursor_pointer()
                .on_click(() => this.choose(item))
                .child(
                  h_flex()
                    .gap(10)
                    .items_center()
                    .flex_1()
                    .overflow_hidden()
                    .child(glyph)
                    .child(
                      v_flex()
                        .flex_1()
                        .overflow_hidden()
                        .gap(1)
                        .child(
                          h_flex()
                            .gap(6)
                            .items_center()
                            .child(div().text_size(14).font_semibold().text_color(t.foreground).truncate().child(item.name))
                            .when(item.active, (b) =>
                              b.child(div().px(5).py(1).rounded(4).bg(t.raised).text_size(10).text_color(t.accent).child("active")),
                            )
                            .when(item.kind === "rig", (b) =>
                              b.child(div().px(5).py(1).rounded(4).bg(t.raised).text_size(10).text_color(t.muted).child("+ Space")),
                            ),
                        )
                        .when(Boolean(item.subtitle), (sub) =>
                          sub.child(div().text_size(11.5).text_color(t.dim).truncate().child(item.subtitle)),
                        ),
                    ),
                )
                .child(
                  div()
                    .px(6)
                    .py(2)
                    .rounded(5)
                    .bg(t.chrome)
                    .text_size(11)
                    .text_color(t.dim)
                    .child(item.machine),
                );
            }),
          ),
      );
  }
}
