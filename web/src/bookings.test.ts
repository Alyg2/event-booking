import { describe, expect, it } from "vitest";
import { bookEvent, createBooker, isBookable } from "./bookings";
import type { PublicEvent } from "./events";

const event: PublicEvent = {
  id: 7,
  organizer: { id: 1, displayName: "Org" },
  title: "Gig",
  description: "",
  location: "Hall",
  startsAt: "2030-01-01T19:00:00.000Z",
  totalSeats: 10,
  seatsLeft: 3,
  status: "scheduled",
  version: 1,
  detailsChangedAt: null,
  cancelledAt: null,
  createdAt: "2029-01-01T00:00:00.000Z",
  updatedAt: "2029-01-01T00:00:00.000Z",
};

const now = new Date("2029-06-01T00:00:00Z");

describe("isBookable", () => {
  it("is true for a scheduled event in the future with seats left", () => {
    expect(isBookable(event, now)).toBe(true);
  });

  it("is false when the event is full, cancelled or has started", () => {
    expect(isBookable({ ...event, seatsLeft: 0 }, now)).toBe(false);
    expect(isBookable({ ...event, status: "cancelled" }, now)).toBe(false);
    expect(isBookable(event, new Date("2030-01-01T19:00:00Z"))).toBe(false);
    expect(isBookable(event, new Date("2031-01-01T00:00:00Z"))).toBe(false);
  });
});

describe("bookEvent", () => {
  it("POSTs to /v1/events/:id/bookings and returns the booking", async () => {
    const calls: { url: string; method: string | undefined; key: string | null }[] = [];
    const booking = { id: 3, eventId: 7, status: "active", createdAt: "2029-06-01T00:00:00.000Z", cancelledAt: null };
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), method: init?.method, key: new Headers(init?.headers).get("Idempotency-Key") });
      return new Response(JSON.stringify(booking), { status: 201 });
    };

    const result = await bookEvent(7, "key-1", fetchFn);

    expect(calls).toEqual([{ url: "/v1/events/7/bookings", method: "POST", key: "key-1" }]);
    expect(result).toEqual({ ok: true, status: 201, data: booking });
  });

  it("hands back the API's error, e.g. EVENT_FULL, for the page to show", async () => {
    const fetchFn: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { code: "EVENT_FULL", message: "The event is full" } }), { status: 409 });

    const result = await bookEvent(7, "key-1", fetchFn);

    expect(result).toEqual({ ok: false, status: 409, code: "EVENT_FULL", message: "The event is full" });
  });
});

describe("createBooker (one Idempotency-Key per booking attempt)", () => {
  // A fake API that answers with the given statuses in turn (0 = the network
  // failed) and records the key each request carried.
  function fakeApi(statuses: number[]) {
    const keys: (string | null)[] = [];
    const fetchFn: typeof fetch = async (_input, init) => {
      keys.push(new Headers(init?.headers).get("Idempotency-Key"));
      const status = statuses.shift();
      if (status === undefined || status === 0) throw new TypeError("Failed to fetch");
      const body = status < 400 ? { id: 3, eventId: 7 } : { error: { code: "SOMETHING", message: "Something" } };
      return new Response(JSON.stringify(body), { status });
    };
    return { fetchFn, keys };
  }

  // Predictable keys: key-1, key-2, ...
  function counterKeys() {
    let n = 0;
    return () => `key-${(n += 1)}`;
  }

  it("uses a new key for each click once the previous one got a definite answer", async () => {
    const api = fakeApi([201, 409]);
    const book = createBooker(counterKeys());

    await book(7, api.fetchFn);
    await book(7, api.fetchFn);

    expect(api.keys).toEqual(["key-1", "key-2"]);
  });

  it("reuses the same key when retrying after a network error, so the retry can't book twice", async () => {
    // The first request may have reached the server and booked; only the
    // answer was lost. Same key = the server replays instead of booking again.
    const api = fakeApi([0, 201, 201]);
    const book = createBooker(counterKeys());

    expect((await book(7, api.fetchFn)).ok).toBe(false);
    expect((await book(7, api.fetchFn)).ok).toBe(true);
    await book(7, api.fetchFn);

    expect(api.keys).toEqual(["key-1", "key-1", "key-2"]);
  });

  it("also reuses the key after a 5xx (e.g. a proxy timeout: the outcome is unknown)", async () => {
    const api = fakeApi([504, 201]);
    const book = createBooker(counterKeys());

    await book(7, api.fetchFn);
    await book(7, api.fetchFn);

    expect(api.keys).toEqual(["key-1", "key-1"]);
  });

  it("starts a new key for a different event, even if the last attempt's outcome is unknown", async () => {
    const api = fakeApi([0, 201]);
    const book = createBooker(counterKeys());

    await book(7, api.fetchFn);
    await book(8, api.fetchFn);

    expect(api.keys).toEqual(["key-1", "key-2"]);
  });

  it("makes UUID keys by default", async () => {
    const api = fakeApi([201]);

    await createBooker()(7, api.fetchFn);

    expect(api.keys[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
