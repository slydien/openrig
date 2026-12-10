import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { EventBus } from "../domain/event-bus.js";
import type { PersistedEvent } from "../domain/types.js";

export const eventsRoute = new Hono();

/** A replay is read and written this many events at a time, never built whole. */
const REPLAY_PAGE = 500;

/** Event types this stream doesn't carry, live or replayed: one-per-send diagnostics the log keeps for their own readers,
 *  which would otherwise fill a viewer's newest-N replay and its cache. */
const OMITTED_TYPES: readonly string[] = ["transport.delivery_evidence", "transport.prompt_observation"];

function getEventBus(c: { get: (key: string) => unknown }): EventBus {
  return c.get("eventBus" as never) as EventBus;
}

const RECENT_DEFAULT = 50;
const RECENT_MAX = 200;
const RECENT_MAX_TYPES = 32;

// GET /recent?type=a&type=b (or type=a,b)&limit=n&rigId=r: the newest stored events of the named types, newest first,
// as one JSON answer. For pollers (the Herdr app's Feed) that can't hold the SSE stream below open. Types are required,
// so a reader asks for what it shows and the per-send diagnostics stay out.
eventsRoute.get("/recent", (c) => {
  const types = [...new Set((c.req.queries("type") ?? []).flatMap((t) => t.split(",")).map((t) => t.trim()).filter(Boolean))];
  const omitted = types.filter((t) => OMITTED_TYPES.includes(t));
  if (omitted.length) return c.json({ error: "type_omitted", message: `not listed here (per-send diagnostics): ${omitted.join(", ")}` }, 400);
  if (types.length === 0) return c.json({ error: "type_required", message: "name at least one event type: ?type=node.launched" }, 400);
  if (types.length > RECENT_MAX_TYPES) return c.json({ error: "too_many_types", message: `at most ${RECENT_MAX_TYPES} types` }, 400);
  const raw = c.req.query("limit");
  const limit = raw === undefined ? RECENT_DEFAULT : /^\d+$/.test(raw) ? Math.min(Number(raw), RECENT_MAX) : NaN;
  if (Number.isNaN(limit) || limit < 1) return c.json({ error: "limit_invalid", message: `limit is 1..${RECENT_MAX}` }, 400);
  const rigId = c.req.query("rigId") || undefined;
  return c.json({ events: getEventBus(c).recentOfTypes(types, limit, rigId) });
});

eventsRoute.get("/", (c) => {
  const rigId = c.req.query("rigId"); // Optional — omit for global stream
  // `?replay=<n>` asks for the newest n events (0: none); `all`, no `replay` or any other value, the whole log, as before
  // the parameter existed.
  const replay = c.req.query("replay");
  const replayCount = replay !== undefined && /^\d+$/.test(replay) ? Number(replay) : null;

  // EventSource sends Last-Event-ID when it reconnects: the events after it are replayed, whatever `replay` says.
  const lastEventIdRaw = c.req.header("Last-Event-ID");
  const lastEventId = lastEventIdRaw === undefined ? null : parseInt(lastEventIdRaw, 10);

  const eventBus = getEventBus(c);

  return streamSSE(c, async (stream) => {
    // Buffer for live events arriving during replay
    const buffer: PersistedEvent[] = [];
    let replaying = true;
    let maxReplayedSeq = 0;

    // 1. Subscribe to live bus BEFORE replay query (no gap)
    const unsubscribe = eventBus.subscribe((event) => {
      // A transient event (view.changed) is never stored, so it is never replayed and its seq is its cause's: this
      // stream carries stored events only, live and replayed alike.
      if (event.transient) return;
      if (OMITTED_TYPES.includes(event.type)) return;
      // Rig-scoped: filter by rigId. Global: accept all events.
      if (rigId) {
        const eventRigId = "rigId" in event ? (event as { rigId: string }).rigId : null;
        if (eventRigId !== rigId) return;
      }
      if (replaying) {
        buffer.push(event);
      } else {
        // Stream directly — skip if already sent during replay
        if (event.seq <= maxReplayedSeq) return;
        stream.writeSSE({ id: String(event.seq), data: JSON.stringify(event) }).catch(() => {});
      }
    });

    const aborted = new Promise<void>((resolve) => {
      stream.onAbort(() => resolve());
    });

    try {
      // Where the replay starts, read once subscribed: an event stored after it is either replayed or buffered. Without
      // Last-Event-ID, `?replay=<n>` replays the newest n (0: from now on), the whole log when it holds no more.
      // Where it ends, read once subscribed too: an event stored after it is buffered, so events arriving while the
      // pages are written can neither keep the replay going nor be sent twice.
      const upTo = eventBus.maxSeq();
      // A client can reconnect to an older database after a backup is restored. Its old cursor then points past the
      // log, so keeping it would discard every live event until the new log catches up. Treat that cursor as a fresh
      // connection and honor its replay preference; replays may repeat events from the old database generation.
      const lastSeq = lastEventId !== null && (isNaN(lastEventId) || lastEventId <= upTo) ? (isNaN(lastEventId) ? 0 : lastEventId)
        : replayCount === null ? 0
        : eventBus.seqBeforeNewest(replayCount, rigId, OMITTED_TYPES);
      maxReplayedSeq = lastSeq;

      // 2. Replay missed events from DB, a page at a time
      for (let page = eventBus.replayPage(lastSeq, upTo, REPLAY_PAGE, rigId, OMITTED_TYPES); page.length > 0 && !stream.aborted;
        page = eventBus.replayPage(maxReplayedSeq, upTo, REPLAY_PAGE, rigId, OMITTED_TYPES)) {
        for (const event of page) {
          await stream.writeSSE({ id: String(event.seq), data: JSON.stringify(event) });
          if (event.seq > maxReplayedSeq) maxReplayedSeq = event.seq;
        }
      }

      // 3. Drain buffer while still in replaying mode (new live events
      //    continue to buffer, preserving monotonic ordering)
      //    Drain in a loop since new events may arrive during drain.
      while (buffer.length > 0) {
        const snapshot = buffer.splice(0);
        for (const event of snapshot) {
          if (event.seq <= maxReplayedSeq) continue; // dedup
          await stream.writeSSE({ id: String(event.seq), data: JSON.stringify(event) });
          if (event.seq > maxReplayedSeq) maxReplayedSeq = event.seq;
        }
      }

      // 4. Switch to live mode — new events go directly to stream
      replaying = false;

      // 4. Keep stream alive until client disconnects
      await aborted;
    } finally {
      unsubscribe();
    }
  });
});
