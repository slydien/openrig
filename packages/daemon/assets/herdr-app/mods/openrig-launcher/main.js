// OpenRig Rig Launcher modal dialog.
import { View, div } from "gpui-kit";
import { Input, InputState, h_flex, v_flex } from "gpui-base";
import { checking, closeOverlay, exec, notify, pickFolder, props, setShared, shared, theme } from "herdr";

const RUNTIME_CHOICES = ["", "antigravity", "claude", "codex", "pi"];

async function daemonCall(method, path, body) {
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
    const args = ["-fsS", "--max-time", "15", "-X", method];
    for (const [k, v] of Object.entries(headers)) args.push("-H", `${k}: ${v}`);
    if (raw !== null) args.push("--data-raw", raw);
    args.push(url);
    const r = await exec("curl", args, { on: conn.machine, timeout: 17000 });
    let json = null;
    try { json = r.stdout ? JSON.parse(r.stdout) : null; } catch { /* ignore */ }
    return { ok: r.code === 0, json, error: r.code === 0 ? null : (r.stderr || r.stdout || `exit ${r.code}`).trim() };
  }
  const resp = await fetch(url, { method, headers, ...(raw !== null ? { body: raw } : {}) });
  const text = await resp.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
  return { ok: resp.ok, json, error: resp.ok ? null : (json?.error || text || `HTTP ${resp.status}`) };
}

export default class OpenRigLauncher extends View {
  init(_props, cx) {
    this.specs = [];
    this.selectedSpec = null;
    this.runtimeOverride = "";
    this.folder = "";
    this.launching = false;
    this.error = null;
    this.nameInput = InputState.new({ placeholder: "Rig name (optional)" });
    if (checking()) return;
    this.loadSpecs(cx);
  }

  async close() {
    this.nameInput?.release?.();
  }

  loadSpecs(cx) {
    cx.spawn(async (cx) => {
      const res = await daemonCall("GET", "/api/specs/library");
      if (res.ok) {
        const entries = Array.isArray(res.json?.specs)
          ? res.json.specs
          : Array.isArray(res.json?.entries)
            ? res.json.entries
            : Array.isArray(res.json)
              ? res.json
              : [];
        const rigSpecs = entries.filter((e) => !e.kind || e.kind === "rig");
        this.specs = rigSpecs.length > 0 ? rigSpecs : entries;
        if (!this.selectedSpec && this.specs.length > 0) this.selectedSpec = this.specs[0].id || this.specs[0].name;
      } else {
        this.error = res.error || "Could not load specs";
      }
      cx.notify();
    });
  }

  chooseFolder(cx) {
    cx.spawn(async (cx) => {
      const picked = await pickFolder({ prompt: "Choose project folder" });
      if (picked) {
        this.folder = picked;
        cx.notify();
      }
    });
  }

  launch(cx) {
    if (this.launching || !this.selectedSpec) return;
    this.launching = true;
    this.error = null;
    cx.notify();
    const rigName = String(this.nameInput.value() || "").trim();
    const overlayId = (props() || {}).overlay;
    const specObj = this.specs.find((s) => (s.id || s.name) === this.selectedSpec);
    const conn = shared("openrig.conn") || {};
    let cwd = String(this.folder || "").trim();
    if (cwd && conn.machine && /^\/Users\/[^/]+\/projects(\/|$)/.test(cwd)) {
      cwd = cwd.replace(/^\/Users\/[^/]+\/projects/, "/home/ubuntu/projects");
    }
    cx.spawn(async (cx) => {
      try {
        const res = await daemonCall("POST", "/api/up", {
          sourceRef: specObj?.sourcePath || specObj?.name || this.selectedSpec,
          autoApprove: true,
          ...(rigName ? { rigName } : {}),
          ...(cwd ? { cwdOverride: cwd } : {}),
        });
        if (!res.ok) {
          this.error = res.error || "Launch failed";
        } else {
          const launchedName = res.json?.rigName || res.json?.rig?.name || rigName || specObj?.name || "";
          notify({ title: "Rig launched", body: launchedName || this.selectedSpec, level: "success" });
          setShared("openrig.pendingAutoSpace", { rigName: launchedName || null, at: Date.now() });
          setShared("openrig.refresh", Date.now());
          if (overlayId) closeOverlay(overlayId);
        }
      } finally {
        this.launching = false;
        cx.notify();
      }
    });
  }

  render() {
    const t = theme();
    const overlayId = (props() || {}).overlay;

    return v_flex()
      .id("openrig-launcher-root")
      .size_full()
      .bg(t.popover || t.surface)
      .p(20)
      .gap(14)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(div().text_size(18).font_bold().text_color(t.foreground).child("Launch OpenRig"))
          .when(Boolean(overlayId), (el) =>
            el.child(
              div()
                .id("launcher-close")
                .w(28)
                .h(28)
                .flex()
                .items_center()
                .justify_center()
                .rounded(6)
                .text_size(16)
                .text_color(t.dim)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click(() => closeOverlay(overlayId))
                .child("×"),
            ),
          ),
      )
      .child(
        v_flex()
          .gap(6)
          .child(div().text_size(12).font_semibold().text_color(t.muted).child("RIG SPEC"))
          .child(
            v_flex()
              .id("launcher-specs")
              .h(150)
              .overflow_y_scrollbar()
              .p(6)
              .gap(4)
              .rounded(8)
              .bg(t.background)
              .border(1)
              .border_color(t.border)
              .when(this.specs.length === 0, (el) =>
                el.child(div().p(10).text_size(14).text_color(t.dim).child("Loading specs…")),
              )
              .children(
                this.specs.map((sp) => {
                  const id = sp.id || sp.name;
                  const active = this.selectedSpec === id;
                  return h_flex()
                    .id(`spec-${id}`)
                    .px(10)
                    .h(32)
                    .items_center()
                    .justify_between()
                    .rounded(6)
                    .bg(active ? t.selected : t.background)
                    .hover((s) => s.bg(active ? t.selected : t.hover))
                    .on_click((_e, cx) => {
                      this.selectedSpec = id;
                      cx.notify();
                    })
                    .child(div().text_size(14).font_medium().text_color(t.foreground).truncate().child(sp.name || id))
                    .child(div().text_size(12).text_color(t.dim).child(sp.sourceType || sp.source || "spec"));
                }),
              ),
          ),
      )
      .child(
        h_flex()
          .gap(10)
          .items_center()
          .child(
            Input.new(this.nameInput)
              .flex_1()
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
            div()
              .id("launcher-pick-folder")
              .px(12)
              .h(34)
              .flex()
              .items_center()
              .rounded(7)
              .bg(t.raised)
              .text_color(t.foreground)
              .text_size(13)
              .font_medium()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.chooseFolder(cx))
              .child(this.folder ? "Folder ✓" : "Pick folder…"),
          ),
      )
      .when(Boolean(this.folder), (el) =>
        el.child(div().text_size(12).text_color(t.dim).truncate().child(this.folder)),
      )
      .child(
        v_flex()
          .gap(6)
          .child(div().text_size(12).font_semibold().text_color(t.muted).child("RUNTIME OVERRIDE"))
          .child(
            h_flex()
              .gap(6)
              .children(
                RUNTIME_CHOICES.map((rt) =>
                  div()
                    .id(`lrt-${rt || "default"}`)
                    .px(11)
                    .h(30)
                    .flex()
                    .items_center()
                    .rounded(6)
                    .text_size(13)
                    .font_medium()
                    .bg(this.runtimeOverride === rt ? t.selected : t.background)
                    .text_color(this.runtimeOverride === rt ? t.foreground : t.muted)
                    .border(1)
                    .border_color(this.runtimeOverride === rt ? t.accent : t.border)
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => {
                      this.runtimeOverride = rt;
                      cx.notify();
                    })
                    .child(rt || "spec default"),
                ),
              ),
          ),
      )
      .when(Boolean(this.error), (el) =>
        el.child(div().text_size(13).text_color(t.blocked).child(this.error)),
      )
      .child(
        h_flex()
          .mt(6)
          .justify_end()
          .gap(8)
          .child(
            div()
              .id("launcher-submit")
              .px(16)
              .h(36)
              .flex()
              .items_center()
              .rounded(7)
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .text_size(14)
              .font_semibold()
              .hover((s) => s.bg(t.accent))
              .on_click((_e, cx) => this.launch(cx))
              .child(this.launching ? "Launching…" : "Launch Rig"),
          ),
      );
  }
}
