// Header strip for the OpenRig right-hand Mission Control drawer stack.
import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { layout, props, run, shared, theme } from "herdr";

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children || []) {
    const hit = findNode(child, id);
    if (hit) return hit;
  }
  return null;
}

export default class OpenRigDrawerTabs extends View {
  render() {
    const t = theme();
    const p = props() || {};
    const stackId = p.stack || "openrig-drawer";
    const active = findNode(layout(), stackId)?.active || "openrig-inbox";
    const snap = shared("openrig.state") || {};
    const needsCount = snap.attentionCount || (snap.needsYou || []).length || 0;
    const prCount = Number(shared("openrig.prCount") || 0);

    const tab = (id, label, badge, badgeBg = t.blocked, badgeFg = t.solid_foreground || t.foreground) =>
      h_flex()
        .id(`dt-${id}`)
        .px(10)
        .h(30)
        .gap(5)
        .items_center()
        .rounded(7)
        .bg(active === id ? t.selected : t.chrome)
        .text_color(active === id ? t.foreground : t.muted)
        .hover((s) => s.bg(active === id ? t.selected : t.hover).text_color(t.foreground))
        .on_click(() => run("layout.select", { stack: stackId, child: id }))
        .child(div().text_size(12.5).font_semibold().child(label))
        .when(badge > 0, (el) =>
          el.child(
            div()
              .px(5)
              .py(1)
              .rounded(5)
              .bg(badgeBg)
              .text_color(badgeFg)
              .text_size(11)
              .font_semibold()
              .child(String(badge)),
          ),
        );

    return h_flex()
      .id("openrig-drawer-tabs")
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
          .child(tab("openrig-inbox", "Inbox", needsCount))
          .child(tab("openrig-queue", "Queue", 0))
          .child(tab("openrig-prs", "PRs", prCount, t.raised, t.foreground))
          .child(tab("openrig-inspector", "Inspector", 0)),
      )
      .child(
        div()
          .id("drawer-close")
          .w(28)
          .h(28)
          .flex()
          .items_center()
          .justify_center()
          .rounded(6)
          .text_size(15)
          .text_color(t.dim)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => run("layout.hide", { id: stackId }))
          .child("×"),
      );
  }
}
