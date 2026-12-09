// OpenRig Harness Usage Panel: compact bottom-sidebar usage & quota meters
// inspired by Berserk / Herdr harness usage bars.
// - Claude & Codex: live 5h & 7d quota windows from OpenRig `/api/provider/usage`.
// - Antigravity CLI (`agy`): live 5h & 7d quota buckets from `agy usage --json`
//   (polled gently every 60s while visible, and on manual ↻ refresh).
import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { checking, exec, notify, run, setShared, shared, terminals, theme, window } from "herdr";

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

function parseAgyUsage(stdout) {
  if (!stdout) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const groups = parsed?.command?.data?.groups;
  if (!Array.isArray(groups) || groups.length === 0) return null;
  return groups.map((g) => {
    const shortName = /gemini/i.test(g.name || "")
      ? "Gemini"
      : /claude|gpt/i.test(g.name || "")
        ? "Claude/GPT"
        : String(g.name || "Quota");
    const buckets = {};
    for (const b of Array.isArray(g.buckets) ? g.buckets : []) {
      const w = String(b.window || "").toLowerCase();
      const rem = typeof b.remaining_fraction === "number" ? b.remaining_fraction : null;
      if (rem === null) continue;
      const usedPercent = Math.max(0, Math.min(100, Math.round((1 - rem) * 100)));
      const key = w === "5h" || w === "five_hour" ? "5h" : w === "weekly" || w === "7d" ? "7d" : w;
      buckets[key] = {
        label: key,
        usedPercent,
        resetsAt: b.reset_time || null,
      };
    }
    return { name: shortName, buckets };
  });
}

async function fetchAgyUsage(machine) {
  const tryRun = async (on) => {
    try {
      const res = await exec("agy", ["usage", "--json"], {
        ...(on ? { on } : {}),
        timeout: 15000,
      });
      if (res.code === 0 && res.stdout) return parseAgyUsage(res.stdout);
    } catch {
      // agy not installed or unreachable on this target
    }
    return null;
  };
  if (machine) {
    const remote = await tryRun(machine);
    if (remote) return remote;
  }
  return tryRun(null);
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
  init(_props, cx) {
    this.refreshing = false;
    this.loadingAgy = false;
    this.wasHidden = false;
    this.agyGroups = null;
    this.lastMachine = undefined;
    this.size = { width: 300, height: 230 };
    if (checking()) return;

    cx.timer.every(60000, (cx) => {
      if (window()?.visible === false) {
        this.wasHidden = true;
        return;
      }
      this.pollAgy(cx);
    });
    this.pollAgy(cx);
  }

  pollAgy(cx) {
    if (this.loadingAgy) return;
    this.loadingAgy = true;
    const machine = shared("openrig.conn")?.machine || shared("openrig.machine") || null;
    this.lastMachine = machine;
    cx.spawn(async (cx) => {
      try {
        const groups = await fetchAgyUsage(machine);
        if (groups) this.agyGroups = groups;
      } finally {
        this.loadingAgy = false;
        cx.notify();
      }
    });
  }

  triggerRefresh(cx) {
    if (this.refreshing) return;
    this.refreshing = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const machine = shared("openrig.conn")?.machine || shared("openrig.machine") || null;
        const [prov, agy] = await Promise.all([refreshProviderUsage(), fetchAgyUsage(machine)]);
        if (agy) this.agyGroups = agy;
        if (!prov.ok && !agy) {
          notify({ title: "Usage refresh", body: prov.error || "Could not refresh usage", level: "warning" });
        }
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
    const trackW = 92;
    const barW = clamped === 0 ? 0 : Math.max(4, Math.round((clamped / 100) * trackW));
    const fill = meterColor(clamped, t);
    return h_flex()
      .gap(7)
      .items_center()
      .child(div().w(24).flex_none().text_size(11).font_medium().text_color(t.dim).child(label))
      .child(
        div()
          .w(trackW)
          .flex_none()
          .h(7)
          .rounded(4)
          .bg(t.border)
          .overflow_hidden()
          .when(barW > 0, (el) => el.child(div().w(barW).h(7).rounded(4).bg(fill))),
      )
      .child(div().w(34).flex_none().text_size(12).font_semibold().text_color(t.foreground).child(`${clamped}%`))
      .when(Boolean(resetStr), (el) =>
        el.child(div().flex_1().min_w(0).text_size(11).text_color(t.dim).truncate().child(resetStr)),
      );
  }

  render(cx) {
    if (!checking()) {
      const visible = window()?.visible !== false;
      const curMachine = shared("openrig.conn")?.machine || shared("openrig.machine") || null;
      if ((this.wasHidden && visible) || (curMachine !== this.lastMachine && !this.loadingAgy)) {
        this.wasHidden = false;
        this.pollAgy(cx);
      }
    }

    const t = theme();
    const snap = shared("openrig.state") || {};
    const rail = (this.size?.width || 300) < 120;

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

    if (this.agyGroups?.length) ensure("antigravity");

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
            let pct = r.windows.five_hour?.usedPercent ?? r.windows.weekly?.usedPercent ?? null;
            if (r.key === "antigravity" && this.agyGroups?.[0]) {
              pct = this.agyGroups[0].buckets["5h"]?.usedPercent ?? this.agyGroups[0].buckets["7d"]?.usedPercent ?? pct;
            }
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
              .child(this.refreshing || this.loadingAgy ? "…" : "↻"),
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
              const isAgy = r.key === "antigravity";

              return v_flex()
                .id(`usage-${r.key}`)
                .p(10)
                .gap(6)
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
                .when(isAgy && Array.isArray(this.agyGroups) && this.agyGroups.length > 0, (el) =>
                  el.children(
                    this.agyGroups.map((g, gi) =>
                      v_flex()
                        .id(`agy-grp-${gi}`)
                        .gap(4)
                        .when(this.agyGroups.length > 1, (hdr) =>
                          hdr.child(div().text_size(10).font_semibold().text_color(t.dim).child(g.name.toUpperCase())),
                        )
                        .when(Boolean(g.buckets["5h"]), (b) =>
                          b.child(this.renderBar("5h", g.buckets["5h"].usedPercent, formatReset(g.buckets["5h"].resetsAt), t)),
                        )
                        .when(Boolean(g.buckets["7d"]), (b) =>
                          b.child(this.renderBar("7d", g.buckets["7d"].usedPercent, formatReset(g.buckets["7d"].resetsAt), t)),
                        ),
                    ),
                  ),
                )
                .when(isAgy && !this.agyGroups, (el) =>
                  el.child(div().text_size(11).text_color(t.dim).child(this.loadingAgy ? "Loading quota…" : "Click ↻ to fetch quota")),
                )
                .when(!isAgy && typeof w5?.usedPercent === "number", (el) =>
                  el.child(this.renderBar("5h", w5.usedPercent, formatReset(w5.resetsAt), t)),
                )
                .when(!isAgy && typeof w7?.usedPercent === "number", (el) =>
                  el.child(this.renderBar("7d", w7.usedPercent, formatReset(w7.resetsAt), t)),
                )
                .when(!isAgy && !hasWindows && r.peakCtx !== null, (el) =>
                  el.child(this.renderBar("ctx", r.peakCtx, "peak", t)),
                );
            }),
          ),
      );
  }
}
