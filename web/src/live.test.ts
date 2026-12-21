import { describe, expect, it } from "vitest";
import type { ApiResult } from "./api";
import type { PublicEvent } from "./events";
import { applyUpdate, newer, parseLiveUpdate, watchEvent, type LiveUpdate, type StreamLike } from "./live";

const baseEvent: PublicEvent = {
  id: 7,
  organizer: { id: 1, displayName: "Org" },
  title: "Gig",
  description: "",
  location: "Hall",
  startsAt: "2030-01-01T19:00:00.000Z",
  totalSeats: 10,
  seatsLeft: 10,
  status: "scheduled",
  version: 1,
  detailsChangedAt: null,
  cancelledAt: null,
  createdAt: "2029-01-01T00:00:00.000Z",
  updatedAt: "2029-01-01T00:00:00.000Z",
};
const eventAt = (version: number, seatsLeft: number, fields: Partial<PublicEvent> = {}): PublicEvent => ({
  ...baseEvent,
  version,
  seatsLeft,
  ...fields,
});
const update = (
  version: number,
  seatsLeft: number,
  status: LiveUpdate["status"] = "scheduled",
  fields: Partial<LiveUpdate> = {},
): LiveUpdate => ({
  eventId: 7,
  version,
  seatsLeft,
  status,
  title: baseEvent.title,
  location: baseEvent.location,
  startsAt: baseEvent.startsAt,
  ...fields,
});

describe("newer", () => {
  it("takes the incoming value when there is nothing yet", () => {
    expect(newer(null, update(3, 5))).toEqual(update(3, 5));
  });

  it("takes a higher version", () => {
    expect(newer(update(3, 5), update(4, 4))).toEqual(update(4, 4));
  });

  it("ignores an older version: a late message never undoes a newer one", () => {
    expect(newer(update(4, 4), update(3, 5))).toEqual(update(4, 4));
  });

  it("takes the incoming one on a tie (same version = same state; a fresh fetch has every field)", () => {
    const current = eventAt(4, 4);
    const fetched = eventAt(4, 4, { title: "Gig (edited)" });
    expect(newer(current, fetched)).toBe(fetched);
  });
});

describe("applyUpdate", () => {
  it("puts a newer update's seats, status and version on the event, keeping the rest", () => {
    expect(applyUpdate(eventAt(1, 10), update(2, 9, "cancelled"))).toEqual(
      eventAt(2, 9, { status: "cancelled" }),
    );
  });

  // PRD user story 7: a new time or place shows without a refetch.
  it("puts a newer update's title, place and time on the event, keeping the description", () => {
    const event = eventAt(1, 10, { description: "Bring a coat" });
    const moved = update(2, 10, "scheduled", {
      title: "Gig (moved)",
      location: "Big Hall",
      startsAt: "2030-02-01T20:30:00.000Z",
    });

    expect(applyUpdate(event, moved)).toEqual(
      eventAt(2, 10, {
        description: "Bring a coat",
        title: "Gig (moved)",
        location: "Big Hall",
        startsAt: "2030-02-01T20:30:00.000Z",
      }),
    );
  });

  it("ignores an older update's place and time", () => {
    const event = eventAt(5, 3, { location: "Big Hall" });
    expect(applyUpdate(event, update(4, 3, "scheduled", { location: "Old Hall" }))).toBe(event);
  });

  it("returns the same event for an older or equal version", () => {
    const event = eventAt(5, 3);
    expect(applyUpdate(event, update(4, 9))).toBe(event);
    expect(applyUpdate(event, update(5, 9))).toBe(event);
  });

  it("returns the same event for an update about another event, or none", () => {
    const event = eventAt(1, 10);
    expect(applyUpdate(event, { ...update(9, 0), eventId: 8 })).toBe(event);
    expect(applyUpdate(event, null)).toBe(event);
  });
});

describe("parseLiveUpdate", () => {
  it("reads a well-formed message", () => {
    expect(parseLiveUpdate(JSON.stringify(update(2, 9)))).toEqual(update(2, 9));
  });

  it("returns null for anything else", () => {
    expect(parseLiveUpdate("not json")).toBeNull();
    expect(parseLiveUpdate(JSON.stringify({ eventId: 7, version: 2 }))).toBeNull();
    expect(parseLiveUpdate(JSON.stringify({ ...update(2, 9), status: "deleted" }))).toBeNull();
    expect(parseLiveUpdate(JSON.stringify({ ...update(2, 9), location: 5 }))).toBeNull();
    const { startsAt: _dropped, ...noTime } = update(2, 9);
    expect(parseLiveUpdate(JSON.stringify(noTime))).toBeNull();
  });
});

// A stand-in for the browser's EventSource that the test drives by hand.
class FakeStream implements StreamLike {
  closed = false;
  private openListeners: Array<() => void> = [];
  private messageListeners: Array<(data: string) => void> = [];
  constructor(readonly url: string) {}
  onOpen(listener: () => void): void {
    this.openListeners.push(listener);
  }
  onMessage(listener: (data: string) => void): void {
    this.messageListeners.push(listener);
  }
  close(): void {
    this.closed = true;
  }
  // The connection (re)opens, as EventSource's "open" event.
  open(): void {
    for (const listener of this.openListeners) listener();
  }
  send(data: LiveUpdate): void {
    for (const listener of this.messageListeners) listener(JSON.stringify(data));
  }
}

// A fetch the test answers by hand, in any order it likes.
function controllableFetch() {
  const calls: Array<{ id: string; answer: (result: ApiResult<PublicEvent>) => Promise<void> }> = [];
  const fetchEvent = (id: string) =>
    new Promise<ApiResult<PublicEvent>>((resolve) => {
      calls.push({
        id,
        // Resolve, then let the watcher's .then run before the test goes on.
        answer: async (result) => {
          resolve(result);
          await new Promise((done) => setTimeout(done, 0));
        },
      });
    });
  return { calls, fetchEvent };
}
const ok = (event: PublicEvent): ApiResult<PublicEvent> => ({ ok: true, status: 200, data: event });

function setUp() {
  const streams: FakeStream[] = [];
  const shown: PublicEvent[] = [];
  const failures: Array<ApiResult<PublicEvent>> = [];
  const { calls, fetchEvent } = controllableFetch();
  const watcher = watchEvent(
    "7",
    { onEvent: (event) => shown.push(event), onFetchFailed: (result) => failures.push(result) },
    {
      openStream: (url) => {
        const stream = new FakeStream(url);
        streams.push(stream);
        return stream;
      },
      fetchEvent,
    },
  );
  return { watcher, streams, shown, failures, calls };
}

describe("watchEvent", () => {
  it("opens the stream first, then fetches the event", () => {
    const { streams, calls } = setUp();

    expect(streams.map((s) => s.url)).toEqual(["/v1/events/7/stream"]);
    expect(calls.map((c) => c.id)).toEqual(["7"]);
  });

  it("shows the fetched event, then each newer message", async () => {
    const { streams, shown, calls } = setUp();
    await calls[0]!.answer(ok(eventAt(1, 10)));

    streams[0]!.send(update(2, 9));

    expect(shown).toEqual([eventAt(1, 10), eventAt(2, 9)]);
  });

  it("ignores a message older than what it shows", async () => {
    const { streams, shown, calls } = setUp();
    await calls[0]!.answer(ok(eventAt(5, 3)));

    streams[0]!.send(update(4, 4));

    expect(shown).toEqual([eventAt(5, 3)]);
  });

  it("keeps a message that arrived before the fetch answered, if it is newer", async () => {
    const { streams, shown, calls } = setUp();
    streams[0]!.send(update(3, 7));

    // The fetch read the row before that change committed.
    await calls[0]!.answer(ok(eventAt(2, 8)));

    expect(shown).toEqual([eventAt(3, 7)]);
  });

  it("keeps the fetched event when it is newer than an early message", async () => {
    const { streams, shown, calls } = setUp();
    streams[0]!.send(update(3, 7));

    await calls[0]!.answer(ok(eventAt(4, 6)));

    expect(shown).toEqual([eventAt(4, 6)]);
  });

  it("refetches on every (re)connect, and a stale answer never wins", async () => {
    const { streams, shown, calls } = setUp();
    await calls[0]!.answer(ok(eventAt(1, 10)));

    streams[0]!.open();
    streams[0]!.open();
    expect(calls).toHaveLength(3);

    // Answers arrive out of order: the newer first, then the older.
    await calls[2]!.answer(ok(eventAt(6, 2)));
    await calls[1]!.answer(ok(eventAt(4, 5)));

    expect(shown).toEqual([eventAt(1, 10), eventAt(6, 2)]);
  });

  it("refresh() fetches again through the same rule (for after the user's own book or cancel)", async () => {
    const { watcher, shown, calls } = setUp();
    await calls[0]!.answer(ok(eventAt(1, 10)));

    const done = watcher.refresh();
    await calls[1]!.answer(ok(eventAt(2, 9, { title: "Gig (edited)" })));
    await done;

    expect(shown.at(-1)).toEqual(eventAt(2, 9, { title: "Gig (edited)" }));
  });

  it("reports a failed first fetch (e.g. 404) and closes the stream", async () => {
    const { streams, failures, calls } = setUp();
    const notFound: ApiResult<PublicEvent> = { ok: false, status: 404, code: "EVENT_NOT_FOUND", message: "Event not found" };

    await calls[0]!.answer(notFound);

    expect(failures).toEqual([notFound]);
    expect(streams[0]!.closed).toBe(true);
  });

  it("keeps showing the event if a refetch on reconnect fails", async () => {
    const { streams, shown, failures, calls } = setUp();
    await calls[0]!.answer(ok(eventAt(1, 10)));

    streams[0]!.open();
    await calls[1]!.answer({ ok: false, status: 0, code: "NETWORK_ERROR", message: "Cannot reach the API" });

    expect(failures).toEqual([]);
    expect(shown).toEqual([eventAt(1, 10)]);
  });

  it("stop() closes the stream and ignores answers that arrive later", async () => {
    const { watcher, streams, shown, calls } = setUp();

    watcher.stop();
    await calls[0]!.answer(ok(eventAt(1, 10)));
    streams[0]!.send(update(2, 9));

    expect(streams[0]!.closed).toBe(true);
    expect(shown).toEqual([]);
  });
});
