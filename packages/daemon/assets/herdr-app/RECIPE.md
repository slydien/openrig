# OpenRig Mission Control

A ground-up native Herdr layout for OpenRig multi-agent fleets powered directly by `herdr-core` (`hc`). Operators monitor every rig, pod, and seat (including Antigravity CLI, Claude Code, Codex, and Pi) in one native GPUI window: a left Fleet tree, a central stage switching between the six-lane Mission Pulse board and active terminals, and a right Mission Drawer for Needs You approvals, Queue & Rig Chatroom, and Seat Inspector—plus non-destructive pop-out seat windows.

## What you see

- **Top bar (`openrig-topbar`, 38 px, `chrome`):** OpenRig connection dot (`done` when connected, `blocked` when offline), stage switcher pills (`Pulse` / `Terminals`), live seat counter, clickable `▲ N needs you` escalation pill, machine selector (`host: local` or any connected `hc` machine such as `ai-dev`), `+ Rig` primary button (`solid`), and `Drawer` toggle.
- **Left fleet sidebar (`openrig-fleet`, 268 px resizable, collapsible to 56 px rail):** Collapsible Rigs → Seats hierarchy showing each seat's live status glyph, runtime icon (`icons/antigravity.svg`, `icons/claude.svg`, `icons/codex.svg`, `icons/pi.svg`), logical ID, `◌ parked with baton` sub-label when parked, and context usage percentage. Below the rigs sits an optional `HERDR SPACES` section (toggled by the `show_herdr_spaces` layout option).
- **Center stage (`openrig-stage`, weight 3):** Stack switching between:
  - `openrig-pulse`: Six-lane Mission Pulse board (`▲ NEEDS YOU`, `◌ PARKED WITH BATON`, `⧗ BLOCKED`, `● NOW`, `✓ JUST FINISHED`, `○ UP NEXT`) on `canvas` with `surface` cards.
  - `openrig-tabs`: Standard Herdr `{ "tab": "active" }` terminal surface with 8 px gap (4 px in compact density) and `pane` headers.
- **Right mission drawer (`openrig-drawer`, 372 px resizable, 36 px `openrig-drawer-tabs` header):** Stack switching between:
  - `openrig-inbox`: everything that needs the person: permission Approve/Deny cards, seats waiting at a prompt, questions and human-gate rows, with an inline reply box.
  - `openrig-queue`: open queue rows (pending, in-progress, blocked), newest first, with summary, state and from → to; click a row for its body. Plus a per-rig Chatroom tab.
  - `openrig-inspector`: Selected seat metadata, runtime switcher (`antigravity`, `claude`, `codex`, `pi`), `Pop out` / `Interrupt` / `Handover` / `Restart` buttons, and a live 10-line `terminalRows()` tail.

## How it behaves

- **Status states:** `working` renders a native `.frames` braille spinner in `theme().working`; `blocked` renders a native `.loop("opacity")` dot in `theme().blocked`; `done` renders a steady dot in `theme().done`; `idle` renders a steady dot in `theme().idle`.
- **Clicks & windows:** Clicking a seat in `openrig-fleet` or `openrig-pulse` opens or raises a floating `kind: "window"` overlay containing `openrig-seat-header` (32 px) over `{ "terminal": "<hc-addr>" }`. Closing that window calls `closeOverlay` only—never `terminal.kill`—so the seat keeps running in `herdr-core`. Right-clicking a seat opens `openrig-seat-menu`.
- **Keys (`keys.openrig.json`, section `layout:openrig`):** `alt-1` Pulse, `alt-2` Explorer, `alt-3` Terminals, `alt-4` Inbox, `alt-5` Queue & Chat, `alt-6` Inspector, `ctrl-shift-b` toggle fleet sidebar, `ctrl-shift-i` toggle drawer, `ctrl-shift-j` next Needs You item (`openrig-inbox.next`), `ctrl-shift-n` open Rig Launcher (`openrig-launcher`). `cmd-k` opens (or closes) the kernel agents' window: a floating window (`openrig-kernel-tabs` over the seat's own terminal) opened on `operator-agent@kernel`, with a tab per live kernel agent; `cmd-shift-]` / `cmd-shift-[` switch agents while it is open (otherwise they keep Herdr's `tab.next` / `tab.prev`). Closing it never kills a seat's terminal. To install the keys, `python3 merge-keys.py keys.openrig.json ~/.config/herdr-app/keys.json` adds the bindings your `keys.json` lacks, never replaces a key you already bind (it prints each as a CONFLICT), notes keys your `terminal` section also binds (those win while a terminal has focus), and keeps a backup of the old file. It never creates a missing `keys.json`, and the first merge makes the file yours: Herdr stops upgrading an edited keys file to new default shortcuts. Inside `openrig-fleet`, `j`/`k` move selection, `Enter` pops out the seat window, and `l`/`Right` hands focus to the stage via `pane.go`.
- **Alerts & power:** Only `openrig-topbar` polls the OpenRig daemon (every 3 s, paused automatically when `window()?.visible === false` and refreshed on return). New escalations update the Dock badge (`setBadge`), window title (`setWindowTitle`), post a `notify()` toast, and optionally play `playSound("blocked")`.

## Built from

- **Layout:** `layouts/openrig.json` with root options `sidebar_mode`, `drawer_mode`, `show_herdr_spaces`, `sound_on_escalation`, and `wall_density`.
- **Mods (`mods/openrig-*/`):** `openrig-topbar` (with `bridge.js`), `openrig-fleet`, `openrig-pulse`, `openrig-drawer-tabs`, `openrig-inbox`, `openrig-queue`, `openrig-inspector`, `openrig-seat-header`, `openrig-launcher`, `openrig-seat-menu`, `openrig-crash-cart`, `openrig-space-picker`, `openrig-prs`, `openrig-kernel-tabs`.
- **Rig Spaces:** `openrig-topbar/rig-space.js` names a rig's Space `<project> · <team>` (the folder most of its seats work in, then the rig name) and records the Space's id (shared `openrig.rigSpaces`, kept across restarts), so renaming the Space or its rig tab never opens a second one; a Space it hasn't recorded is found by its tab named after the rig; a Space still named just after the rig is renamed once, and a name the person chose is kept. Seats that come up after the Space was made get their own `hc attach` viewer pane (once per seat terminal, remembered in shared `openrig.seatPanesAsked` across restarts, so a pane the person closed stays closed).
- **Shipped mods & icons used:** `pane` header inside `openrig-tabs`; built-in `icons/antigravity.svg`, `icons/claude.svg`, `icons/codex.svg`, `icons/pi.svg`.
- **Herdr APIs & commands:** `exec` (`curl` on remote machines, `rig daemon start` in Crash Cart), `readTextFile` (`~/.openrig/daemon.json`), `fetch` (local daemon), `terminals()`, `agents()`, `spaces()`, `machines()`, `focused()`, `terminalRows()`, `setAgentOrder()`, `openOverlay()`, `closeOverlay()`, `pickFolder()`, `notify()`, `playSound()`, `setBadge()`, `setWindowTitle()`, `shared()` / `setShared()`, `layoutOptions()`, `window()?.visible`, `checking()`, `nextCommand()`, and commands `layout.select`, `layout.toggle`, `layout.show`, `layout.hide`, `pane.focus`, `pane.go`, `space.select`, `terminal.send_key`, `mod.open`.

## Watch out

- **Remote daemon discovery:** When `herdr-app` runs on macOS and OpenRig runs on a remote Linux host (e.g., `ai-dev`) connected via `hc`, click `host: local` in the top bar to switch to that machine; `openrig-topbar` reads `~/.openrig/daemon.json` and sends daemon HTTP requests via `exec("curl", ..., { on: machine })` so no port forwarding is required.
- **Fleet safety rail:** Managed OpenRig seats must never receive `herdr.space` / `herdr.tab` labels; always view them via layout `{ "terminal": "<addr>" }` blocks or `openOverlay({ kind: "window" })` so closing a tab or window never terminates an active agent.
- **Check mode:** Every mod with background or I/O setup guards `if (checking()) return;` so `herdr-app check` stays side-effect-free.

## Done when

1. Every `mods/openrig-*/main.js` passes `herdr-app check <mod-dir>` with exit 0.
2. Switching to `layout.switch {"name":"openrig"}` loads cleanly with zero `layout.error`.
3. Selecting the host running OpenRig daemon shows live rigs and seats in `openrig-fleet` and `openrig-pulse`.
4. Clicking a live seat opens a floating window with live terminal I/O; closing the floating window leaves `hc ls` showing the seat still `live`.
5. Approving/denying a permission request in `openrig-inbox` calls `POST /api/activity/permission-requests/:askId/decide` and clears the Dock badge.
