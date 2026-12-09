// OpenRig Harness Usage Panel: compact bottom-sidebar usage & quota meters
// inspired by Berserk / Herdr harness usage bars. Shows live 5h & 7d provider
// rate-limit bars from OpenRig's `/api/provider/usage` alongside live active
// harness counts (Antigravity, Claude Code, Codex, Pi) from `openrig.state` + `terminals()`.
import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, notify, run, setShared, shared, terminals, theme } from "herdr";

const HARNESS_META = {
  claude: { label: "Claude", icon: "icons/claude.svg", tint: false },
  antigravity: { label: "Antigravity", icon: "icons/antigravity.svg", tint: false },
  codex: { label: "Codex", icon: "icons/codex.svg", tint: true },
  pi: { label: "Pi", icon: "icons/pi.svg", tint: true },
};

function normalizeHarness(raw) {
  const s = String(raw || "").toLowerCase();
  if (s === "claude-code" || s === "claude") return "claude";
  if (s === "antigravity" || s === "agy") return "antigravity";
  if (s === "codex" || s === "openai") return "codex";
  if (s === "pi" || s === "omp") return "pi";
  return null;
}

function formatReset(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return "now";
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  if (hrs < 24) return remM > 0 ? `${hrs}h${remM}m` : `${hrs}h`;
  const days = Math.floor(hrs / 24);
  const remH = hrs % 24;
  return remH > 0 ? `${days}d${remH}h` : `${days}d`;
}

function meterColor(pct, t) {
  if (pct >= 85) return t.blocked;
  if (pct >= 60) return t.working;
  return t.done;
}

async function refreshProviderUsage() {
  const conn = shared("openrig.conn") || { baseUrl: "http://127.0.0.1:7433", token: null, machine: null };
  const url = `${String(conn.baseUrl || "http://127.0.0.1:7433").replace(/\/+$/, "")}/api/provider/usage/refresh`;
  const headers = { Accept: "application/json", "Content-Type": "application/json" };
  if (conn.token) headers["Authorization"] = `Bearer ${conn.token}`;
  if (conn.machine) {
    const args = ["-fsS", "--max-time", "8", "-X", "POST", "--data-raw", "{}"];
    for (const [k, v] of Object.entries(headers)) args.push("-H", `${k}: ${v}`);
    args.push(url);
    const r = await exec("curl", args, { on: conn.machine, timeout: 9500 });
    return { ok: r.code === 0, error: r.code === 0 ? null : (r.stderr || r.stdout || `exit ${r.code}`).trim() };
  }
  try {
    const resp = await fetch(url, { method: "POST", headers, body: "{}" });
    return { ok: resp.ok, error: resp.ok ? null : (await resp.text()) || `HTTP ${resp.status}` };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

export default class OpenRigUsage extends View {
  init() {
    this.refreshing = false;
    this.size = { width: 300, height: 176 };
  }

  triggerRefresh(cx) {
    if (this.refreshing) return;
    this.refreshing = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await refreshProviderUsage();
        if (!res.ok) notify({ title: "Usage refresh", body: res.error || "Could not refresh usage", level: "warning" });
        setShared("openrig.refresh", Date.now());
      } finally {
        this.refreshing = false;
        cx.notify();
      }
    });
  }

  renderIcon(key, t) {
    const meta = HARNESS_META[key];
    if (!meta) return div().w(15).h(15);
    if (meta.tint) return svg(meta.icon).w(15).h(15).text_color(t.muted);
    return image(meta.icon).w(15).h(15);
  }

  renderBar(label, pct, resetStr, t) {
    const clamped = Math.max(0, Math.min(100, Math.round(pct)));
    const barW = Math.max(4, Math.round((clamped / 100) * 86));
    const fill = meterColor(clamped, t);
    return h_flex()
      .gap(6)
      .items_center()
      .child(div().w(24).text_size(11).font_medium().text_color(t.dim).child(label))
      .child(
        div()
          .w(86)
          .h(6)
          .rounded(3)
          .bg(t.background)
          .overflow_hidden()
          .child(div().w(barW).h(6).rounded(3).bg(fill)),
      )
      .child(div().w(34).text_size(12).font_semibold().text_color(t.foreground).child(`${clamped}%`))
      .when(Boolean(resetStr), (el) =>
        el.child(div().flex_1().text_size(11).text_color(t.dim).truncate().child(resetStr)),
      );
  }

  render() {
    const t = theme();
    const snap = shared("openrig.state") || {};
    const rail = (this.size?.width || 300) < 120;

    // Aggregate live harness stats from both OpenRig seats AND all herdr-core terminals.
    const stats = {};
    const ensure = (k) => {
      if (!stats[k]) stats[k] = { key: k, live: 0, working: 0, peakCtx: null, windows: {} };
      return stats[k];
    };

    for (const u of snap.usage || []) {
      const k = normalizeHarness(u.provider);
      if (!k) continue;
      const entry = ensure(k);
      entry.windows = { ...entry.windows, ...(u.windows || {}) };
    }

    const seenAddrs = new Set();
    for (const s of snap.seats || []) {
      const k = normalizeHarness(s.runtime);
      if (!k || !s.alive) continue;
      const entry = ensure(k);
      entry.live += 1;
      if (s.herdrAddress) seenAddrs.add(s.herdrAddress);
      if (s.status === "working" || s.status === "busy") entry.working += 1;
      if (typeof s.contextPercent === "number") {
        entry.peakCtx = entry.peakCtx === null ? s.contextPercent : Math.max(entry.peakCtx, s.contextPercent);
      }
    }

    // Also include live ad-hoc herdr-core agent terminals (like this agy session!) so Antigravity shows live too.
    for (const tm of terminals() || []) {
      if (!tm || tm.state !== "live" || seenAddrs.has(tm.address)) continue;
      const k = normalizeHarness(tm.program?.key || tm.agent || tm.status?.app);
      if (!k) continue;
      const entry = ensure(k);
      entry.live += 1;
      if (tm.status === "working") entry.working += 1;
    }

    const order = ["claude", "antigravity", "codex", "pi"];
    const rows = order.filter((k) => stats[k]).map((k) => stats[k]);

    if (rail) {
      return v_flex()
        .id("openrig-usage-rail")
        .size_full()
        .bg(t.chrome)
        .border_t(1)
        .border_color(t.border)
        .p(6)
        .gap(6)
        .items_center()
        .on_size_change((size, cx) => {
          this.size = size;
          cx.notify();
        })
        .children(
          rows.slice(0, 3).map((r) => {
            const pct = r.windows.five_hour?.usedPercent ?? r.windows.weekly?.usedPercent ?? null;
            return v_flex()
              .id(`ur-${r.key}`)
              .items_center()
              .gap(2)
              .child(this.renderIcon(r.key, t))
              .child(
                div()
                  .text_size(10)
                  .font_semibold()
                  .text_color(pct !== null ? meterColor(pct, t) : t.muted)
                  .child(pct !== null ? `${Math.round(pct)}%` : `${r.live}`),
              );
          }),
        );
    }

    return v_flex()
      .id("openrig-usage-root")
      .size_full()
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .on_size_change((size, cx) => {
        this.size = size;
        cx.notify();
      })
      .child(
        h_flex()
          .px(14)
          .h(32)
          .items_center()
          .justify_between()
          .border_b(1)
          .border_color(t.border)
          .child(div().text_size(11).font_semibold().text_color(t.muted).child("HARNESS USAGE"))
          .child(
            div()
              .id("usage-refresh")
              .px(6)
              .h(22)
              .flex()
              .items_center()
              .rounded(5)
              .text_size(12)
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => this.triggerRefresh(cx))
              .child(this.refreshing ? "…" : "↻"),
          ),
      )
      .child(
        v_flex()
          .id("openrig-usage-scroll")
          .flex_1()
          .overflow_y_scrollbar()
          .p(10)
          .gap(8)
          .when(rows.length === 0, (el) =>
            el.child(div().p(4).text_size(12).text_color(t.dim).child("No active harness telemetry yet.")),
          )
          .children(
            rows.map((r) => {
              const meta = HARNESS_META[r.key] || { label: r.key };
              const w5 = r.windows.five_hour;
              const w7 = r.windows.weekly;
              const hasWindows = typeof w5?.usedPercent === "number" || typeof w7?.usedPercent === "number";

              return v_flex()
                .id(`usage-${r.key}`)
                .p(9)
                .gap(5)
                .rounded(8)
                .bg(t.surface)
                .border(1)
                .border_color(t.border)
                .hover((s) => s.border_color(t.accent))
                .on_click(() => run("layout.select", { stack: "openrig-stage", child: "openrig-explorer" }))
                .child(
                  h_flex()
                    .items_center()
                    .justify_between()
                    .gap(6)
                    .child(
                      h_flex()
                        .gap(7)
                        .items_center()
                        .child(this.renderIcon(r.key, t))
                        .child(div().text_size(13).font_semibold().text_color(t.foreground).child(meta.label)),
                    )
                    .child(
                      div()
                        .px(6)
                        .py(1)
                        .rounded(5)
                        .bg(t.background)
                        .text_size(11)
                        .font_medium()
                        .text_color(r.working > 0 ? t.working : t.muted)
                        .child(r.working > 0 ? `${r.working}/${r.live} active` : `${r.live} live`),
                    ),
                )
                .when(typeof w5?.usedPercent === "number", (el) =>
                  el.child(this.renderBar("5h", w5.usedPercent, formatReset(w5.resetsAt), t)),
                )
                .when(typeof w7?.usedPercent === "number", (el) =>
                  el.child(this.renderBar("7d", w7.usedPercent, formatReset(w7.resetsAt), t)),
                )
                .when(!hasWindows && r.peakCtx !== null, (el) =>
                  el.child(this.renderBar("ctx", r.peakCtx, "peak", t)),
                );
            }),
          ),
      );
  }
}
