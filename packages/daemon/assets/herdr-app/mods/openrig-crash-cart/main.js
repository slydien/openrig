// OpenRig Crash Cart overlay: starts the daemon on the selected host
// (`rig daemon start`) or triggers fleet restore (`POST /api/crash-cart/restore-fleet`).
import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { closeOverlay, exec, notify, props, setShared, shared, theme } from "herdr";

export default class OpenRigCrashCart extends View {
  init() {
    this.busy = null;
    this.output = null;
  }

  startDaemon(cx) {
    if (this.busy) return;
    const conn = shared("openrig.conn") || {};
    this.busy = "start";
    this.output = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await exec("rig", ["daemon", "start"], {
          ...(conn.machine ? { on: conn.machine } : {}),
          timeout: 20000,
        });
        this.output = (res.stdout || res.stderr || (res.code === 0 ? "Daemon started" : `Exit ${res.code}`)).trim();
        setShared("openrig.refresh", Date.now());
      } catch (err) {
        this.output = String(err?.message || err);
      } finally {
        this.busy = null;
        cx.notify();
      }
    });
  }

  restoreFleet(cx) {
    if (this.busy) return;
    const conn = shared("openrig.conn") || { baseUrl: "http://127.0.0.1:7433", token: null, machine: null };
    const url = `${String(conn.baseUrl || "http://127.0.0.1:7433").replace(/\/+$/, "")}/api/crash-cart/restore-fleet`;
    this.busy = "restore";
    this.output = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (conn.machine) {
          const args = ["-fsS", "--max-time", "15", "-X", "POST", "-H", "Content-Type: application/json", "--data-raw", "{}"];
          if (conn.token) args.push("-H", `Authorization: Bearer ${conn.token}`);
          args.push(url);
          const res = await exec("curl", args, { on: conn.machine, timeout: 17000 });
          this.output = res.code === 0 ? "Fleet restore started." : (res.stderr || res.stdout || `exit ${res.code}`).trim();
        } else {
          const headers = { "Content-Type": "application/json" };
          if (conn.token) headers["Authorization"] = `Bearer ${conn.token}`;
          const resp = await fetch(url, { method: "POST", headers, body: "{}" });
          this.output = resp.ok ? "Fleet restore started." : (await resp.text()) || `HTTP ${resp.status}`;
        }
        notify({ title: "OpenRig Crash Cart", body: this.output, level: "info" });
        setShared("openrig.refresh", Date.now());
      } catch (err) {
        this.output = String(err?.message || err);
      } finally {
        this.busy = null;
        cx.notify();
      }
    });
  }

  render() {
    const t = theme();
    const overlayId = (props() || {}).overlay;
    const snap = shared("openrig.state") || {};
    const conn = shared("openrig.conn") || {};

    return v_flex()
      .id("openrig-crash-cart")
      .size_full()
      .p(16)
      .gap(12)
      .bg(t.popover || t.surface)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(div().text_size(15).font_semibold().text_color(t.foreground).child("OpenRig Crash Cart"))
          .when(Boolean(overlayId), (el) =>
            el.child(
              div()
                .id("cc-close")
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
        div()
          .text_size(12)
          .text_color(t.muted)
          .child(
            snap.connected
              ? `Connected to ${conn.baseUrl || "local daemon"}${conn.machine ? ` on ${conn.machine}` : ""}.`
              : `Cannot reach OpenRig daemon (${conn.baseUrl || "http://127.0.0.1:7433"}): ${snap.error || "offline"}`,
          ),
      )
      .child(
        h_flex()
          .gap(8)
          .child(
            div()
              .id("cc-start")
              .px(12)
              .h(30)
              .flex()
              .items_center()
              .rounded(6)
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .text_size(12)
              .font_semibold()
              .on_click((_e, cx) => this.startDaemon(cx))
              .child(this.busy === "start" ? "Starting…" : "Start daemon"),
          )
          .child(
            div()
              .id("cc-restore")
              .px(12)
              .h(30)
              .flex()
              .items_center()
              .rounded(6)
              .bg(t.raised)
              .text_color(t.foreground)
              .text_size(12)
              .on_click((_e, cx) => this.restoreFleet(cx))
              .child(this.busy === "restore" ? "Restoring…" : "Restore fleet"),
          )
          .child(
            div()
              .id("cc-retry")
              .px(10)
              .h(30)
              .flex()
              .items_center()
              .rounded(6)
              .bg(t.chrome)
              .text_color(t.muted)
              .text_size(12)
              .on_click(() => setShared("openrig.refresh", Date.now()))
              .child("Retry"),
          ),
      )
      .when(Boolean(this.output), (el) =>
        el.child(
          div()
            .p(8)
            .rounded(6)
            .bg(t.background)
            .border(1)
            .border_color(t.border)
            .text_size(11)
            .text_color(t.muted)
            .child(this.output),
        ),
      );
  }
}
