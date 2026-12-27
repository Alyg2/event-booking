import { describe, expect, it } from "vitest";
import {
  bookEvent,
  bookingAction,
  bookingClosedReason,
  cancelBooking,
  createBooker,
  getMyBooking,
  isBookable,
  listMyBookings,
  myBookingLabels,
  type Booking,
  type MyBooking,
} from "./bookings";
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

const activeBooking: Booking = {
  id: 3,
  eventId: 7,
  status: "active",
  createdAt: "2029-06-01T00:00:00.000Z",
  cancelledAt: null,
};

describe("bookingAction (which button the event page shows)", () => {
  it("offers Cancel when the user holds an active booking of a cancellable event", () => {
    expect(bookingAction(event, activeBooking, true, now)).toBe("cancel");
    // Even when the event is full: the user holds one of the seats.
    expect(bookingAction({ ...event, seatsLeft: 0 }, activeBooking, true, now)).toBe("cancel");
  });

  it("offers nothing to a booking holder once the event has started or was cancelled", () => {
    expect(bookingAction(event, activeBooking, true, new Date("2030-01-01T19:00:00Z"))).toBe("none");
    expect(bookingAction({ ...event, status: "cancelled" }, activeBooking, true, now)).toBe("none");
  });

  it("offers Book to a logged-in user without a booking, Log in to a visitor", () => {
    expect(bookingAction(event, null, true, now)).toBe("book");
    expect(bookingAction(event, null, false, now)).toBe("login");
  });

  it("offers nothing when the event can't be booked", () => {
    expect(bookingAction({ ...event, seatsLeft: 0 }, null, true, now)).toBe("none");
    expect(bookingAction({ ...event, seatsLeft: 0 }, null, false, now)).toBe("none");
  });
});

describe("cancelBooking", () => {
  it("POSTs to /v1/bookings/:id/cancel and returns the cancelled booking", async () => {
    const calls: { url: string; method: string | undefined }[] = [];
    const cancelled = { ...activeBooking, status: "cancelled", cancelledAt: "2029-06-02T00:00:00.000Z" };
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), method: init?.method });
      return new Response(JSON.stringify(cancelled), { status: 200 });
    };

    const result = await cancelBooking(3, fetchFn);

    expect(calls).toEqual([{ url: "/v1/bookings/3/cancel", method: "POST" }]);
    expect(result).toEqual({ ok: true, status: 200, data: cancelled });
  });

  it("hands back the API's error, e.g. EVENT_STARTED", async () => {
    const fetchFn: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { code: "EVENT_STARTED", message: "The event has already started" } }), {
        status: 409,
      });

    expect(await cancelBooking(3, fetchFn)).toEqual({
      ok: false,
      status: 409,
      code: "EVENT_STARTED",
      message: "The event has already started",
    });
  });
});

describe("getMyBooking", () => {
  it("GETs /v1/events/:id/bookings/mine and unwraps the booking (or null)", async () => {
    const urls: string[] = [];
    const answers = [{ booking: activeBooking }, { booking: null }];
    const fetchFn: typeof fetch = async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify(answers.shift()), { status: 200 });
    };

    expect(await getMyBooking(7, fetchFn)).toEqual({ ok: true, status: 200, data: activeBooking });
    expect(await getMyBooking(7, fetchFn)).toEqual({ ok: true, status: 200, data: null });
    expect(urls).toEqual(["/v1/events/7/bookings/mine", "/v1/events/7/bookings/mine"]);
  });
});

const myBooking: MyBooking = {
  id: 3,
  status: "active",
  createdAt: "2029-06-01T00:00:00.000Z",
  cancelledAt: null,
  event: { id: 7, title: "Gig", startsAt: "2030-01-01T19:00:00.000Z", location: "Hall", status: "scheduled" },
  eventCancelled: false,
  detailsChanged: false,
};

describe("listMyBookings", () => {
  it("GETs /v1/me/bookings with the tab, and the cursor URL-encoded when there is one", async () => {
    const urls: string[] = [];
    const fetchFn: typeof fetch = async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ data: [myBooking], nextCursor: null }), { status: 200 });
    };

    const result = await listMyBookings("upcoming", null, fetchFn);
    await listMyBookings("past", "a+b/c=", fetchFn);

    expect(urls).toEqual(["/v1/me/bookings?when=upcoming", "/v1/me/bookings?when=past&cursor=a%2Bb%2Fc%3D"]);
    expect(result).toEqual({ ok: true, status: 200, data: { data: [myBooking], nextCursor: null } });
  });
});

describe("bookingClosedReason", () => {
  it("is null while the event can be booked", () => {
    expect(bookingClosedReason(event, now)).toBeNull();
  });

  it("explains why there is no Book button", () => {
    expect(bookingClosedReason({ ...event, seatsLeft: 0 }, now)).toMatch(/full/);
    expect(bookingClosedReason({ ...event, startsAt: now.toISOString() }, now)).toMatch(/already started/);
    expect(bookingClosedReason({ ...event, status: "cancelled" }, now)).toMatch(/cancelled/);
  });

  it("gives the most final reason first", () => {
    const over = { ...event, seatsLeft: 0, startsAt: "2029-01-01T00:00:00Z" };
    expect(bookingClosedReason(over, now)).toMatch(/already started/);
    expect(bookingClosedReason({ ...over, status: "cancelled" }, now)).toMatch(/cancelled/);
  });
});

describe("myBookingLabels", () => {
  it("is empty for an active booking of an unchanged, scheduled event", () => {
    expect(myBookingLabels(myBooking)).toEqual([]);
  });

  it("says Event cancelled, Updated and Booking cancelled when they apply", () => {
    expect(myBookingLabels({ ...myBooking, eventCancelled: true })).toEqual(["Event cancelled"]);
    expect(myBookingLabels({ ...myBooking, detailsChanged: true })).toEqual(["Updated"]);
    expect(myBookingLabels({ ...myBooking, status: "cancelled", cancelledAt: "2029-06-02T00:00:00.000Z" })).toEqual([
      "Booking cancelled",
    ]);
    expect(
      myBookingLabels({ ...myBooking, status: "cancelled", eventCancelled: true, detailsChanged: true }),
    ).toEqual(["Booking cancelled", "Event cancelled", "Updated"]);
  });
});
