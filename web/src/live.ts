import type { ApiResult } from "./api";
import { getEvent, type PublicEvent } from "./events";

// Live seat count for the event page (PRD "Web logic": the live-seat hook).
//
// The server sends { eventId, version, seatsLeft, status, title, location,
// startsAt } over SSE after every committed change. Two sources of the same truth can disagree for a
// moment: the REST fetch and the stream. The rule that settles it: every
// change bumps the event's version, so whichever copy has the higher version
// is the newer one, and anything older is ignored.

// One SSE message, as GET /v1/events/:id/stream sends it.
export type LiveUpdate = {
  eventId: number;
  version: number;
  seatsLeft: number;
  status: "scheduled" | "cancelled";
  title: string;
  location: string;
  startsAt: string;
};

// "Ignore older versions": keep current unless incoming is at least as new.
// A tie goes to incoming: same version means same state, and a fresh fetch
// carries every field (e.g. a new description), while a message doesn't.
export function newer<T extends { version: number }>(current: T | null, incoming: T): T {
  return current !== null && current.version > incoming.version ? current : incoming;
}

// The event with a live update laid over it, if the update is newer. A
// message has seats, status, title, place and time (PRD user story 7); the
// rest (the description) comes with the next fetch: on reconnect, or after
// the user's own book or cancel.
export function applyUpdate(event: PublicEvent, update: LiveUpdate | null): PublicEvent {
  if (update === null || update.eventId !== event.id || update.version <= event.version) return event;
  const { version, seatsLeft, status, title, location, startsAt } = update;
  return { ...event, version, seatsLeft, status, title, location, startsAt };
}

// The message text as a LiveUpdate, or null if it isn't one. The stream is
// ours, but a page must never crash on an unexpected message.
export function parseLiveUpdate(data: string): LiveUpdate | null {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { eventId, version, seatsLeft, status, title, location, startsAt } = value as Record<string, unknown>;
  if (typeof eventId !== "number" || typeof version !== "number" || typeof seatsLeft !== "number") return null;
  if (status !== "scheduled" && status !== "cancelled") return null;
  if (typeof title !== "string" || typeof location !== "string" || typeof startsAt !== "string") return null;
  return { eventId, version, seatsLeft, status, title, location, startsAt };
}

// The little of EventSource we use, so tests can pass a fake.
export type StreamLike = {
  // Fires on the first connect and on every automatic reconnect.
  onOpen(listener: () => void): void;
  onMessage(listener: (data: string) => void): void;
  close(): void;
};

// The real one. EventSource reconnects by itself after a dropped
// connection (a few seconds later), firing "open" again each time.
function browserStream(url: string): StreamLike {
  const source = new EventSource(url);
  return {
    onOpen: (listener) => source.addEventListener("open", listener),
    onMessage: (listener) => source.addEventListener("message", (e) => listener(e.data)),
    close: () => source.close(),
  };
}

type WatchHandlers = {
  // The event to show now. Called after the first fetch and after every
  // change, never with an older version than the one before.
  onEvent(event: PublicEvent): void;
  // The first fetch failed (e.g. 404): there is nothing to show.
  onFetchFailed(result: ApiResult<PublicEvent> & { ok: false }): void;
};

type WatchDeps = {
  openStream(url: string): StreamLike;
  fetchEvent(id: string): Promise<ApiResult<PublicEvent>>;
};

// Watch one event: open the stream, then fetch the event, and keep showing
// whichever is newer. Returns stop() (close the stream; call it when the
// page goes away, or the connection stays open) and refresh().
export function watchEvent(
  id: string,
  handlers: WatchHandlers,
  deps: WatchDeps = { openStream: browserStream, fetchEvent: (eventId) => getEvent(eventId) },
): { stop(): void; refresh(): Promise<void> } {
  let event: PublicEvent | null = null;
  // The newest message so far, kept in case it arrives before the first
  // fetch answers (then there's no event to lay it over yet).
  let latest: LiveUpdate | null = null;
  let stopped = false;

  function show(next: PublicEvent) {
    if (next === event) return;
    event = next;
    handlers.onEvent(next);
  }

  // The database is the source of truth; the stream is only a hint. So
  // fetch on every (re)connect: messages sent while we were disconnected
  // are gone for good (Redis pub/sub keeps nothing), and the fetch catches
  // up on them.
  async function refresh(): Promise<void> {
    const result = await deps.fetchEvent(id);
    if (stopped) return;
    if (!result.ok) {
      // Only the first fetch decides "not found / error". Later, a failed
      // refetch (e.g. the network blinked) keeps what we show.
      if (event === null) {
        stream.close();
        handlers.onFetchFailed(result);
      }
      return;
    }
    show(applyUpdate(newer(event, result.data), latest));
  }

  // Stream first, then fetch. The fetch right away makes the page show
  // fast. The fetch on "open" is the one that guarantees nothing is
  // missed: the server registers the connection before it answers, so a
  // change committed after that arrives as a message, and one committed
  // before it is in that fetch. (Fetch only once, before the stream is
  // connected, and a change in between would be in neither.)
  const stream = deps.openStream(`/v1/events/${encodeURIComponent(id)}/stream`);
  stream.onOpen(() => void refresh());
  stream.onMessage((data) => {
    if (stopped) return;
    const update = parseLiveUpdate(data);
    if (update === null) return;
    latest = newer(latest, update);
    if (event !== null) show(applyUpdate(event, update));
  });
  void refresh();

  return {
    stop() {
      stopped = true;
      stream.close();
    },
    refresh,
  };
}
