// cmd-k: a floating window over the layout holding the kernel rig's agents, one at a time, with a tab bar
// (openrig-kernel-tabs) to switch between them. It shows the seats' own core terminals, so the person types to the
// agent; closing the window removes only the view, never a seat's terminal.
import { closeOverlay, openOverlay, run, setShared, shared } from "herdr";

export const POPUP_KEY = "openrig-kernel";
const STATE = "openrig.kernelPopup";
const OPERATOR = "operator-agent@kernel";

const isOperator = (s) => s.sessionName === OPERATOR || s.logicalId === "operator.agent";

// The kernel's live agents from the daemon's seat list, the operator first, then by logical id. The legacy `rig tui`
// dashboard seat (operator.human, runtime terminal) follows the layout's hide_legacy_tui_seat option like the fleet.
export function kernelSeats(snap, hideLegacyTui = true) {
  const rig = (snap?.rigs || []).find((r) => r && r.name === "kernel");
  return (rig?.seats || [])
    .filter((s) => s && s.alive && s.herdrAddress)
    .filter((s) => !(hideLegacyTui && s.logicalId === "operator.human" && s.runtime === "terminal"))
    .sort((a, b) => (isOperator(b) - isOperator(a)) || String(a.logicalId).localeCompare(String(b.logicalId)));
}

export function popupLayout(seats, selected, nonce) {
  const current = seats.find((s) => s.sessionName === selected) || seats[0];
  return {
    type: "column",
    children: [
      {
        id: "openrig-kernel-tabs",
        type: "block",
        size: { px: 38 },
        content: {
          mod: "openrig-kernel-tabs",
          props: {
            nonce,
            selected: current.sessionName,
            seats: seats.map((s) => ({ seat: s.sessionName, logicalId: s.logicalId, runtime: s.runtime || "" })),
          },
        },
      },
      { id: "openrig-kernel-terminal", type: "block", content: { terminal: current.herdrAddress } },
    ],
  };
}

export function popupOpen() {
  const st = shared(STATE);
  return st && st.overlay ? st : null;
}

// Opens the window on `selected` (default: the operator), or switches the open one to it in place.
export function showKernelPopup(snap, hideLegacyTui, selected = null) {
  const seats = kernelSeats(snap, hideLegacyTui);
  if (seats.length === 0) return { ok: false, error: snap?.connected ? "no_kernel_seats" : "offline" };
  const current = seats.find((s) => s.sessionName === selected) || seats[0];
  const nonce = Date.now();
  const overlay = openOverlay({
    kind: "window",
    key: POPUP_KEY,
    width: 0.72,
    height: 0.75,
    layout: popupLayout(seats, current.sessionName, nonce),
  });
  setShared(STATE, { overlay, nonce, seat: current.sessionName });
  run("pane.focus", { terminal: current.herdrAddress });
  return { ok: true, seat: current.sessionName };
}

export function closeKernelPopup() {
  const st = popupOpen();
  setShared(STATE, null);
  if (st) closeOverlay(st.overlay);
}

// The agent `by` places from the shown one (wrapping), or null when the window isn't open.
export function stepSeat(snap, hideLegacyTui, by) {
  const st = popupOpen();
  if (!st) return null;
  const seats = kernelSeats(snap, hideLegacyTui);
  if (seats.length === 0) return null;
  const idx = Math.max(0, seats.findIndex((s) => s.sessionName === st.seat));
  return seats[(idx + by + seats.length) % seats.length].sessionName;
}
