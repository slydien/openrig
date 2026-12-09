// OpenRig Rig Launcher modal dialog: browse installed RigSpecs, pick a project
// folder with `pickFolder()`, choose a runtime override (default, antigravity,
// claude, codex, pi), and launch via `POST /api/up`.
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
    cx.spawn(async (cx) => {
      try {
        const res = await daemonCall("POST", "/api/up", {
          spec: this.selectedSpec,
          ...(rigName ? { name: rigName } : {}),
          ...(this.folder ? { cwd: this.folder } : {}),
          ...(this.runtimeOverride ? { runtime: this.runtimeOverride } : {}),
        });
        if (!res.ok) {
          this.error = res.error || "Launch failed";
        } else {
          notify({ title: "Rig launched", body: rigName || this.selectedSpec, level: "success" });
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
      .p(16)
      .gap(12)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(div().text_size(15).font_semibold().text_color(t.foreground).child("Launch OpenRig"))
          .when(Boolean(overlayId), (el) =>
            el.child(
              div()
                .id("launcher-close")
                .px(6)
                .py(2)
                .rounded(4)
                .text_color(t.dim)
                .hover((s) => s.bg(t.hover))
                .on_click(() => closeOverlay(overlayId))
                .child("×"),
            ),
          ),
      )
      .child(
        v_flex()
          .gap(4)
          .child(div().text_size(11).font_semibold().text_color(t.muted).child("RigSpec"))
          .child(
            v_flex()
              .id("launcher-specs")
              .h(120)
              .overflow_y_scrollbar()
              .p(4)
              .gap(3)
              .rounded(6)
              .bg(t.background)
              .border(1)
              .border_color(t.border)
              .when(this.specs.length === 0, (el) =>
                el.child(div().p(8).text_size(12).text_color(t.dim).child("Loading specs…")),
              )
              .children(
                this.specs.map((sp) => {
                  const id = sp.id || sp.name;
                  const active = this.selectedSpec === id;
                  return h_flex()
                    .id(`spec-${id}`)
                    .px(8)
                    .h(26)
                    .items_center()
                    .justify_between()
                    .rounded(5)
                    .bg(active ? t.selected : t.background)
                    .hover((s) => s.bg(active ? t.selected : t.hover))
                    .on_click((_e, cx) => {
                      this.selectedSpec = id;
                      cx.notify();
                    })
                    .child(div().text_size(12).text_color(t.foreground).truncate().child(sp.name || id))
                    .child(div().text_size(10).text_color(t.dim).child(sp.source || "spec"));
                }),
              ),
          ),
      )
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(
            Input.new(this.nameInput)
              .flex_1()
              .px(8)
              .py(5)
              .rounded(6)
              .bg(t.background)
              .border(1)
              .border_color(t.input || t.border)
              .text_color(t.foreground)
              .text_size(12),
          )
          .child(
            div()
              .id("launcher-pick-folder")
              .px(10)
              .h(28)
              .flex()
              .items_center()
              .rounded(6)
              .bg(t.raised)
              .text_color(t.foreground)
              .text_size(11)
              .on_click((_e, cx) => this.chooseFolder(cx))
              .child(this.folder ? "Folder ✓" : "Pick folder…"),
          ),
      )
      .when(Boolean(this.folder), (el) =>
        el.child(div().text_size(11).text_color(t.dim).truncate().child(this.folder)),
      )
      .child(
        v_flex()
          .gap(5)
          .child(div().text_size(11).font_semibold().text_color(t.muted).child("Runtime override"))
          .child(
            h_flex()
              .gap(5)
              .children(
                RUNTIME_CHOICES.map((rt) =>
                  div()
                    .id(`lrt-${rt || "default"}`)
                    .px(9)
                    .h(24)
                    .flex()
                    .items_center()
                    .rounded(6)
                    .text_size(11)
                    .bg(this.runtimeOverride === rt ? t.selected : t.background)
                    .text_color(this.runtimeOverride === rt ? t.foreground : t.muted)
                    .border(1)
                    .border_color(t.border)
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
        el.child(div().text_size(11).text_color(t.blocked).child(this.error)),
      )
      .child(
        h_flex()
          .mt(4)
          .justify_end()
          .gap(8)
          .child(
            div()
              .id("launcher-submit")
              .px(14)
              .h(30)
              .flex()
              .items_center()
              .rounded(6)
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .text_size(12)
              .font_semibold()
              .on_click((_e, cx) => this.launch(cx))
              .child(this.launching ? "Launching…" : "Launch"),
          ),
      );
  }
}
