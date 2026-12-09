// OpenRig Native GPUI Explorer: full native replacement for the legacy Ink TUI.
// Provides Topology, Specs (Rig / Agent / Workflow with live source preview & Launch),
// Projects, Feed, and System (daemon health, backend switcher, provider bindings)
// with spacious typography and clean GPUI layout.
import { View, div } from "gpui-kit";
import { Input, InputState, h_flex, v_flex } from "gpui-base";
import { checking, exec, layout, notify, pickFolder, run, setShared, shared, theme } from "herdr";

const SECTIONS = [
  { id: "topology", icon: "◈", label: "Topology" },
  { id: "specs", icon: "▤", label: "Specs" },
  { id: "projects", icon: "◫", label: "Projects" },
  { id: "feed", icon: "⚡", label: "Feed" },
  { id: "system", icon: "⚙", label: "System" },
];

const LAUNCH_RUNTIMES = ["", "antigravity", "claude", "codex", "pi"];

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children || []) {
    const hit = findNode(child, id);
    if (hit) return hit;
  }
  return null;
}

function dockSeatInStage(seat) {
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
    setShared("openrig.selectedSeat", seat.sessionName);
    run("layout.set", { layout: cloned });
    run("layout.select", { stack: "openrig-stage", child: "openrig-seat-view" });
    run("pane.focus", { terminal: seat.herdrAddress });
  }
}

async function daemonFetch(method, path, body) {
  const conn = shared("openrig.conn") || { baseUrl: "http://127.0.0.1:7433", token: null, machine: null };
  const url = `${String(conn.baseUrl || "http://127.0.0.1:7433").replace(/\/+$/, "")}${path}`;
  const headers = { Accept: "application/json" };
  if (conn.token) headers["Authorization"] = `Bearer ${conn.token}`;
  let raw = null;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    raw = JSON.stringify(body);
  }
  if (conn.machine) {
    const args = ["-fsS", "--max-time", "10", "-X", method];
    for (const [k, v] of Object.entries(headers)) args.push("-H", `${k}: ${v}`);
    if (raw !== null) args.push("--data-raw", raw);
    args.push(url);
    const r = await exec("curl", args, { on: conn.machine, timeout: 12000 });
    let json = null;
    try { json = r.stdout ? JSON.parse(r.stdout) : null; } catch { /* ignore */ }
    return { ok: r.code === 0, json, error: r.code === 0 ? null : (r.stderr || r.stdout || `exit ${r.code}`).trim() };
  }
  try {
    const resp = await fetch(url, { method, headers, ...(raw !== null ? { body: raw } : {}) });
    const text = await resp.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
    return { ok: resp.ok, json, error: resp.ok ? null : (json?.error || text || `HTTP ${resp.status}`) };
  } catch (err) {
    return { ok: false, json: null, error: String(err?.message || err) };
  }
}

export default class OpenRigExplorer extends View {
  init(_props, cx) {
    this.section = "specs";
    this.specKind = "rig";
    this.specs = [];
    this.selectedSpecId = null;
    this.specDetail = null;
    this.projects = [];
    this.stream = [];
    this.providerStatus = null;
    this.configData = null;
    this.healthData = null;
    this.launchRuntime = "";
    this.launchFolder = "";
    this.busy = null;
    this.loadedKey = null;
    this.specFilter = InputState.new({ placeholder: "Search specs…" });
    if (checking()) return;
    this.loadSection("specs", cx);
  }

  async close() {
    this.specFilter?.release?.();
  }

  loadSection(section, cx) {
    this.section = section;
    const conn = shared("openrig.conn");
    this.loadedKey = `${section}:${conn?.machine || "local"}:${conn?.baseUrl || ""}`;
    cx.spawn(async (cx) => {
      if (section === "specs") {
        const res = await daemonFetch("GET", "/api/specs/library");
        if (res.ok) {
          this.specs = Array.isArray(res.json) ? res.json : Array.isArray(res.json?.specs) ? res.json.specs : [];
          if (!this.selectedSpecId) {
            const firstRig = this.specs.find((s) => s.kind === "rig") || this.specs[0];
            if (firstRig) this.selectSpec(firstRig.id, cx);
          }
        }
      } else if (section === "projects") {
        const res = await daemonFetch("GET", "/api/projects/list");
        if (res.ok) this.projects = Array.isArray(res.json) ? res.json : Array.isArray(res.json?.projects) ? res.json.projects : [];
      } else if (section === "feed") {
        const res = await daemonFetch("GET", "/api/stream/list?limit=40");
        if (res.ok) this.stream = Array.isArray(res.json) ? res.json : Array.isArray(res.json?.items) ? res.json.items : [];
      } else if (section === "system") {
        const [h, p, c] = await Promise.all([
          daemonFetch("GET", "/healthz"),
          daemonFetch("GET", "/api/provider/status"),
          daemonFetch("GET", "/api/config"),
        ]);
        if (h.ok) this.healthData = h.json;
        if (p.ok) this.providerStatus = p.json;
        if (c.ok) this.configData = c.json;
      }
      cx.notify();
    });
  }

  selectSpec(id, cx) {
    this.selectedSpecId = id;
    this.specDetail = null;
    cx.notify();
    cx.spawn(async (cx) => {
      const res = await daemonFetch("GET", `/api/specs/library/${encodeURIComponent(id)}`);
      if (res.ok) this.specDetail = res.json;
      cx.notify();
    });
  }

  launchRigSpec(spec, cx) {
    if (this.busy) return;
    this.busy = `launch:${spec.id}`;
    cx.notify();
    const conn = shared("openrig.conn") || {};
    let cwd = String(this.launchFolder || "").trim();
    if (cwd && conn.machine && /^\/Users\/[^/]+\/projects(\/|$)/.test(cwd)) {
      cwd = cwd.replace(/^\/Users\/[^/]+\/projects/, "/home/ubuntu/projects");
    }
    cx.spawn(async (cx) => {
      try {
        const res = await daemonFetch("POST", "/api/up", {
          sourceRef: spec.sourcePath || spec.name || spec.id,
          autoApprove: true,
          ...(cwd ? { cwdOverride: cwd } : {}),
        });
        if (!res.ok) {
          notify({ title: "Launch failed", body: res.error || "Unknown error", level: "error" });
        } else {
          notify({ title: "Rig launched", body: spec.name || spec.id, level: "success" });
          setShared("openrig.refresh", Date.now());
          this.section = "topology";
        }
      } finally {
        this.busy = null;
        cx.notify();
      }
    });
  }

  setBackend(value, cx) {
    if (this.busy) return;
    this.busy = "backend";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await daemonFetch("POST", "/api/config/terminal.backend", { value });
        if (!res.ok) notify({ title: "Config update failed", body: res.error || "error", level: "error" });
        else {
          notify({ title: "terminal.backend updated", body: `Set to ${value} (applies on daemon restart)`, level: "success" });
          this.loadSection("system", cx);
        }
      } finally {
        this.busy = null;
        cx.notify();
      }
    });
  }

  renderTopology(t, snap) {
    const rigs = snap.rigs || [];
    if (rigs.length === 0) {
      return v_flex()
        .p(20)
        .gap(6)
        .rounded(10)
        .bg(t.surface)
        .border(1)
        .border_color(t.border)
        .child(div().text_size(16).font_semibold().text_color(t.foreground).child("No rigs running"))
        .child(div().text_size(14).text_color(t.muted).child("Open Specs on the left to launch your first agent team."));
    }
    return v_flex()
      .gap(14)
      .child(div().text_size(18).font_bold().text_color(t.foreground).child("Fleet Topology"))
      .children(
        rigs.map((rig) =>
          v_flex()
            .id(`topo-rig-${rig.id}`)
            .p(16)
            .gap(10)
            .rounded(10)
            .bg(t.surface)
            .border(1)
            .border_color(t.border)
            .child(
              h_flex()
                .items_center()
                .justify_between()
                .child(
                  h_flex()
                    .gap(10)
                    .items_center()
                    .child(div().text_size(16).font_bold().text_color(t.foreground).child(rig.name))
                    .child(div().px(8).py(2).rounded(6).bg(t.raised).text_size(12).font_medium().text_color(t.done).child(rig.status)),
                )
                .child(
                  h_flex()
                    .gap(8)
                    .items_center()
                    .child(div().text_size(13).text_color(t.dim).child(`${(rig.seats || []).length} seats`))
                    .child(
                      div()
                        .id(`topo-open-space-${rig.id}`)
                        .px(10)
                        .h(28)
                        .flex()
                        .items_center()
                        .rounded(6)
                        .bg(t.raised)
                        .text_size(12)
                        .font_semibold()
                        .text_color(t.foreground)
                        .hover((s) => s.bg(t.accent).text_color(t.solid_foreground || t.foreground))
                        .cursor_pointer()
                        .on_click(() =>
                          setShared("openrig.openRigSpace", {
                            rigId: rig.id,
                            rigName: rig.name,
                            focus: true,
                            nonce: Date.now(),
                          }),
                        )
                        .child("Open Space"),
                    ),
                ),
            )
            .children(
              (rig.seats || []).map((seat) => {
                const isLegacyTui = seat.logicalId === "operator.human" && seat.runtime === "terminal";
                return h_flex()
                  .id(`topo-seat-${seat.sessionName}`)
                  .p(12)
                  .gap(10)
                  .items_center()
                  .justify_between()
                  .rounded(8)
                  .bg(t.background)
                  .border(1)
                  .border_color(t.border)
                  .hover((s) => s.border_color(t.accent))
                  .child(
                    v_flex()
                      .flex_1()
                      .overflow_hidden()
                      .gap(3)
                      .child(
                        h_flex()
                          .gap(8)
                          .items_center()
                          .child(div().text_size(14).font_semibold().text_color(t.foreground).child(seat.logicalId))
                          .child(div().px(7).py(2).rounded(5).bg(t.raised).text_size(12).text_color(t.muted).child(isLegacyTui ? "legacy-tui" : seat.runtime))
                          .child(div().text_size(12).text_color(t.dim).child(`pod · ${seat.pod}`)),
                      )
                      .child(div().text_size(12).text_color(t.dim).truncate().child(`${seat.sessionName}${seat.herdrAddress ? ` · ${seat.herdrAddress}` : ""}`)),
                  )
                  .child(
                    h_flex()
                      .gap(8)
                      .when(Boolean(seat.herdrAddress) && !isLegacyTui, (el) =>
                        el.child(
                          div()
                            .id(`topo-open-${seat.sessionName}`)
                            .px(12)
                            .h(30)
                            .flex()
                            .items_center()
                            .rounded(6)
                            .bg(t.solid)
                            .text_color(t.solid_foreground)
                            .text_size(13)
                            .font_semibold()
                            .hover((s) => s.bg(t.accent))
                            .on_click(() => dockSeatInStage(seat))
                            .child("Open Terminal"),
                        ),
                      )
                      .child(
                        div()
                          .id(`topo-insp-${seat.sessionName}`)
                          .px(10)
                          .h(30)
                          .flex()
                          .items_center()
                          .rounded(6)
                          .bg(t.raised)
                          .text_color(t.foreground)
                          .text_size(13)
                          .hover((s) => s.bg(t.hover))
                          .on_click(() => {
                            setShared("openrig.selectedSeat", seat.sessionName);
                            run("layout.show", { id: "openrig-drawer" });
                            run("layout.select", { stack: "openrig-drawer", child: "openrig-inspector" });
                          })
                          .child("Inspect"),
                      ),
                  );
              }),
            ),
        ),
      );
  }

  renderSpecs(t) {
    const q = String(this.specFilter.value() || "").trim().toLowerCase();
    const filtered = this.specs.filter((s) => {
      if (this.specKind !== "all" && s.kind !== this.specKind) return false;
      if (!q) return true;
      return `${s.name || ""} ${s.summary || ""} ${s.relativePath || ""}`.toLowerCase().includes(q);
    });
    const counts = {
      rig: this.specs.filter((s) => s.kind === "rig").length,
      agent: this.specs.filter((s) => s.kind === "agent").length,
      workflow: this.specs.filter((s) => s.kind === "workflow").length,
    };
    const active = this.specs.find((s) => s.id === this.selectedSpecId) || filtered[0] || null;
    const rawContent = this.specDetail?.content
      || this.specDetail?.raw
      || this.specDetail?.source
      || this.specDetail?.yaml
      || (this.specDetail ? JSON.stringify(this.specDetail, null, 2) : null);

    const kindTab = (k, label) =>
      div()
        .id(`sk-${k}`)
        .px(10)
        .h(30)
        .flex()
        .items_center()
        .rounded(6)
        .text_size(13)
        .font_medium()
        .bg(this.specKind === k ? t.selected : t.chrome)
        .text_color(this.specKind === k ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          this.specKind = k;
          const first = this.specs.find((s) => k === "all" || s.kind === k);
          if (first) this.selectSpec(first.id, cx);
          else cx.notify();
        })
        .child(label);

    return h_flex()
      .size_full()
      .min_w(0)
      .gap(16)
      .child(
        v_flex()
          .w(280)
          .flex_none()
          .h_full()
          .gap(10)
          .child(
            h_flex()
              .gap(6)
              .child(kindTab("rig", `Rigs (${counts.rig})`))
              .child(kindTab("agent", `Agents (${counts.agent})`))
              .child(kindTab("workflow", `Flows (${counts.workflow})`)),
          )
          .child(
            Input.new(this.specFilter)
              .px(10)
              .py(7)
              .rounded(7)
              .bg(t.background)
              .border(1)
              .border_color(t.input || t.border)
              .text_color(t.foreground)
              .text_size(14),
          )
          .child(
            v_flex()
              .id("specs-list-scroll")
              .flex_1()
              .overflow_y_scrollbar()
              .gap(5)
              .children(
                filtered.map((sp) => {
                  const sel = active && sp.id === active.id;
                  return v_flex()
                    .id(`sp-${sp.id}`)
                    .px(11)
                    .py(9)
                    .gap(3)
                    .rounded(8)
                    .bg(sel ? t.selected : t.surface)
                    .border(1)
                    .border_color(sel ? t.accent : t.border)
                    .hover((s) => s.bg(sel ? t.selected : t.hover))
                    .on_click((_e, cx) => this.selectSpec(sp.id, cx))
                    .child(
                      h_flex()
                        .items_center()
                        .justify_between()
                        .gap(6)
                        .child(div().text_size(14).font_semibold().text_color(t.foreground).truncate().child(sp.name || sp.id))
                        .child(div().px(6).py(1).rounded(4).bg(t.background).text_size(11).text_color(t.dim).child(sp.sourceType || sp.kind || "")),
                    )
                    .when(Boolean(sp.summary), (el) =>
                      el.child(div().text_size(12).text_color(t.muted).truncate().child(sp.summary)),
                    );
                }),
              ),
          ),
      )
      .child(
        v_flex()
          .id("spec-detail-pane")
          .flex_1()
          .min_w(0)
          .h_full()
          .overflow_y_scrollbar()
          .p(18)
          .gap(14)
          .rounded(10)
          .bg(t.surface)
          .border(1)
          .border_color(t.border)
          .when(!active, (el) =>
            el.child(div().w_full().text_size(14).text_color(t.dim).child("Select a spec on the left to inspect or launch it.")),
          )
          .when(Boolean(active), (el) =>
            el
              .child(
                h_flex()
                  .w_full()
                  .min_w(0)
                  .items_center()
                  .justify_between()
                  .gap(12)
                  .child(
                    v_flex()
                      .flex_1()
                      .min_w(0)
                      .gap(3)
                      .child(div().w_full().text_size(18).font_bold().text_color(t.foreground).truncate().child(active.name || active.id))
                      .child(div().w_full().text_size(12).text_color(t.dim).truncate().child(`${active.kind || "spec"} · v${active.version || "1.0"} · ${active.relativePath || active.sourcePath || ""}`)),
                  )
                  .when(active.kind === "rig", (b) =>
                    b.child(
                      div()
                        .id("spec-launch-btn")
                        .flex_none()
                        .px(16)
                        .h(34)
                        .flex()
                        .items_center()
                        .rounded(7)
                        .bg(t.solid)
                        .text_color(t.solid_foreground)
                        .text_size(14)
                        .font_semibold()
                        .hover((s) => s.bg(t.accent))
                        .on_click((_e, cx) => this.launchRigSpec(active, cx))
                        .child(this.busy === `launch:${active.id}` ? "Launching…" : "Launch Rig"),
                    ),
                  ),
              )
              .when(Boolean(active.summary), (s) =>
                s.child(div().w_full().min_w(0).text_size(14).text_color(t.muted).child(active.summary)),
              )
              .when(active.kind === "rig", (s) =>
                s.child(
                  h_flex()
                    .w_full()
                    .flex_wrap()
                    .gap(8)
                    .items_center()
                    .child(div().text_size(13).text_color(t.dim).child("Runtime:"))
                    .children(
                      LAUNCH_RUNTIMES.map((rt) =>
                        div()
                          .id(`exp-rt-${rt || "default"}`)
                          .px(10)
                          .h(28)
                          .flex()
                          .items_center()
                          .rounded(6)
                          .text_size(13)
                          .bg(this.launchRuntime === rt ? t.selected : t.background)
                          .text_color(this.launchRuntime === rt ? t.foreground : t.muted)
                          .border(1)
                          .border_color(this.launchRuntime === rt ? t.accent : t.border)
                          .hover((st) => st.bg(t.hover))
                          .on_click((_e, cx) => {
                            this.launchRuntime = rt;
                            cx.notify();
                          })
                          .child(rt || "default"),
                      ),
                    )
                    .child(
                      div()
                        .id("exp-pick-folder")
                        .px(10)
                        .h(28)
                        .flex()
                        .items_center()
                        .rounded(6)
                        .bg(t.raised)
                        .text_color(t.foreground)
                        .text_size(13)
                        .hover((st) => st.bg(t.hover))
                        .on_click((_e, cx) => {
                          cx.spawn(async (cx) => {
                            const picked = await pickFolder({ prompt: "Choose project folder" });
                            if (picked) {
                              this.launchFolder = picked;
                              cx.notify();
                            }
                          });
                        })
                        .child(this.launchFolder ? "Folder ✓" : "Choose folder…"),
                    ),
                ),
              )
              .child(
                v_flex()
                  .w_full()
                  .min_w(0)
                  .p(14)
                  .gap(3)
                  .rounded(8)
                  .bg(t.background)
                  .border(1)
                  .border_color(t.border)
                  .children(
                    (rawContent ? String(rawContent).split("\n").slice(0, 120) : ["Loading spec source…"]).map((line) =>
                      div().w_full().min_w(0).text_size(13).text_color(t.muted).child(line || " "),
                    ),
                  ),
              ),
          ),
      );
  }

  renderProjects(t) {
    if (this.projects.length === 0) {
      return v_flex()
        .p(20)
        .gap(8)
        .rounded(10)
        .bg(t.surface)
        .border(1)
        .border_color(t.border)
        .child(div().text_size(16).font_semibold().text_color(t.foreground).child("No projects registered yet"))
        .child(div().text_size(14).text_color(t.muted).child("Launch a rig from Specs or click + New Rig in the top bar to bind a project folder."));
    }
    return v_flex()
      .gap(10)
      .child(div().text_size(18).font_bold().text_color(t.foreground).child("Projects"))
      .children(
        this.projects.map((p, i) =>
          v_flex()
            .id(`proj-${p.id || i}`)
            .p(14)
            .gap(4)
            .rounded(10)
            .bg(t.surface)
            .border(1)
            .border_color(t.border)
            .child(div().text_size(15).font_semibold().text_color(t.foreground).child(p.name || p.title || p.id || "Project"))
            .child(div().text_size(13).text_color(t.muted).child(p.path || p.summary || p.status || "")),
        ),
      );
  }

  renderFeed(t, snap) {
    const items = [...(snap.needsYou || []).map((x) => ({ ...x, _urgent: true })), ...this.stream];
    if (items.length === 0) {
      return v_flex()
        .p(20)
        .gap(8)
        .rounded(10)
        .bg(t.surface)
        .border(1)
        .border_color(t.border)
        .child(div().text_size(16).font_semibold().text_color(t.foreground).child("Feed is quiet"))
        .child(div().text_size(14).text_color(t.muted).child("Escalations, approvals, and stream events will appear here live."));
    }
    return v_flex()
      .gap(8)
      .child(div().text_size(18).font_bold().text_color(t.foreground).child("Activity Feed"))
      .children(
        items.slice(0, 40).map((item, i) =>
          v_flex()
            .id(`feed-${item.id || i}`)
            .p(12)
            .gap(4)
            .rounded(10)
            .bg(t.surface)
            .border(1)
            .border_color(item._urgent ? t.blocked : t.border)
            .child(
              h_flex()
                .justify_between()
                .child(div().text_size(14).font_semibold().text_color(t.foreground).child(item.title || item.summary || item.kind || "Event"))
                .child(div().text_size(12).text_color(item._urgent ? t.blocked : t.dim).child(item.seat || item.sender || item.createdAt || "")),
            )
            .when(Boolean(item.body || item.detail), (el) =>
              el.child(div().text_size(13).text_color(t.muted).child(String(item.body || item.detail))),
            ),
        ),
      );
  }

  renderSystem(t, snap) {
    const conn = shared("openrig.conn") || {};
    const backend = this.configData?.settings?.["terminal.backend"]?.value || "herdr-core";
    const bindings = this.providerStatus?.bindings || [];

    const kv = (k, v) =>
      h_flex()
        .justify_between()
        .gap(12)
        .py(2)
        .child(div().text_size(13).text_color(t.dim).child(k))
        .child(div().text_size(13).font_medium().text_color(t.foreground).truncate().child(String(v ?? "—")));

    return v_flex()
      .gap(14)
      .child(div().text_size(18).font_bold().text_color(t.foreground).child("System & Providers"))
      .child(
        v_flex()
          .p(16)
          .gap(8)
          .rounded(10)
          .bg(t.surface)
          .border(1)
          .border_color(t.border)
          .child(div().text_size(15).font_bold().text_color(t.foreground).child("Daemon & Terminal Backend"))
          .child(kv("Host", conn.machine || "local"))
          .child(kv("Endpoint", conn.baseUrl || "http://127.0.0.1:7433"))
          .child(kv("Version", this.healthData?.semver || snap.version || "—"))
          .child(kv("PID", this.healthData?.pid || conn.pid || "—"))
          .child(kv("Active backend", backend))
          .child(
            h_flex()
              .mt(6)
              .gap(8)
              .items_center()
              .child(div().text_size(13).text_color(t.muted).child("Seat backend:"))
              .children(
                ["herdr-core", "tmux"].map((mode) =>
                  div()
                    .id(`sys-be-${mode}`)
                    .px(12)
                    .h(30)
                    .flex()
                    .items_center()
                    .rounded(6)
                    .text_size(13)
                    .font_medium()
                    .bg(backend === mode ? t.selected : t.background)
                    .text_color(backend === mode ? t.foreground : t.muted)
                    .border(1)
                    .border_color(backend === mode ? t.accent : t.border)
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => this.setBackend(mode, cx))
                    .child(mode),
                ),
              ),
          ),
      )
      .child(
        v_flex()
          .p(16)
          .gap(8)
          .rounded(10)
          .bg(t.surface)
          .border(1)
          .border_color(t.border)
          .child(div().text_size(15).font_bold().text_color(t.foreground).child(`Provider Bindings (${bindings.length})`))
          .when(bindings.length === 0, (el) =>
            el.child(div().text_size(13).text_color(t.dim).child("No active provider bindings reported.")),
          )
          .children(
            bindings.slice(0, 16).map((b, i) =>
              h_flex()
                .id(`pb-${i}`)
                .p(10)
                .justify_between()
                .rounded(7)
                .bg(t.background)
                .border(1)
                .border_color(t.border)
                .child(div().text_size(13).font_medium().text_color(t.foreground).child(b.seatSession || "seat"))
                .child(div().text_size(13).text_color(t.muted).child(`${b.runtime || ""} · ${b.configured?.source || "default"}`)),
            ),
          ),
      );
  }

  render(cx) {
    const t = theme();
    const snap = shared("openrig.state") || {};
    const conn = shared("openrig.conn");
    const wantKey = `${this.section}:${conn?.machine || "local"}:${conn?.baseUrl || ""}`;
    if (!checking() && snap.connected && this.loadedKey !== wantKey) {
      this.loadSection(this.section, cx);
    }

    return h_flex()
      .id("openrig-explorer-root")
      .size_full()
      .bg(t.canvas)
      .child(
        v_flex()
          .w(180)
          .flex_none()
          .h_full()
          .p(12)
          .gap(4)
          .bg(t.chrome)
          .border_r(1)
          .border_color(t.border)
          .child(div().px(10).py(6).text_size(11).font_bold().text_color(t.muted).child("EXPLORER"))
          .children(
            SECTIONS.map((s) =>
              h_flex()
                .id(`exp-nav-${s.id}`)
                .px(12)
                .h(36)
                .gap(10)
                .items_center()
                .rounded(8)
                .text_size(14)
                .font_medium()
                .bg(this.section === s.id ? t.selected : t.chrome)
                .text_color(this.section === s.id ? t.foreground : t.muted)
                .hover((st) => st.bg(this.section === s.id ? t.selected : t.hover).text_color(t.foreground))
                .on_click((_e, cx) => this.loadSection(s.id, cx))
                .child(div().text_size(14).child(s.icon))
                .child(div().child(s.label)),
            ),
          ),
      )
      .child(
        v_flex()
          .id("openrig-explorer-body")
          .flex_1()
          .min_w(0)
          .h_full()
          .overflow_y_scrollbar()
          .p(18)
          .gap(12)
          .child(
            this.section === "topology"
              ? this.renderTopology(t, snap)
              : this.section === "specs"
                ? this.renderSpecs(t)
                : this.section === "projects"
                  ? this.renderProjects(t)
                  : this.section === "feed"
                    ? this.renderFeed(t, snap)
                    : this.renderSystem(t, snap),
          ),
      );
  }
}
