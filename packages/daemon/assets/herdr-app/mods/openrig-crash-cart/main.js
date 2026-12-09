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
      .p(20)
      .gap(14)
      .bg(t.popover || t.surface)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(div().text_size(18).font_semibold().text_color(t.foreground).child("OpenRig Crash Cart"))
          .when(Boolean(overlayId), (el) =>
            el.child(
              div()
                .id("cc-close")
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
        div()
          .text_size(14)
          .text_color(t.muted)
          .child(
            snap.connected
              ? `Connected to ${conn.baseUrl || "local daemon"}${conn.machine ? ` on ${conn.machine}` : ""}.`
              : `Cannot reach OpenRig daemon (${conn.baseUrl || "http://127.0.0.1:7433"}): ${snap.error || "offline"}`,
          ),
      )
      .child(
        h_flex()
          .gap(10)
          .child(
            div()
              .id("cc-start")
              .px(14)
              .h(34)
              .flex()
              .items_center()
              .rounded(7)
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .text_size(13)
              .font_semibold()
              .hover((s) => s.bg(t.accent))
              .on_click((_e, cx) => this.startDaemon(cx))
              .child(this.busy === "start" ? "Starting…" : "Start daemon"),
          )
          .child(
            div()
              .id("cc-restore")
              .px(14)
              .h(34)
              .flex()
              .items_center()
              .rounded(7)
              .bg(t.raised)
              .text_color(t.foreground)
              .text_size(13)
              .font_medium()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.restoreFleet(cx))
              .child(this.busy === "restore" ? "Restoring…" : "Restore fleet"),
          )
          .child(
            div()
              .id("cc-retry")
              .px(12)
              .h(34)
              .flex()
              .items_center()
              .rounded(7)
              .bg(t.chrome)
              .border(1)
              .border_color(t.border)
              .text_color(t.muted)
              .text_size(13)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => setShared("openrig.refresh", Date.now()))
              .child("Retry"),
          ),
      )
      .when(Boolean(this.output), (el) =>
        el.child(
          div()
            .p(10)
            .rounded(7)
            .bg(t.background)
            .border(1)
            .border_color(t.border)
            .text_size(13)
            .text_color(t.muted)
            .child(this.output),
        ),
      );
  }
}
