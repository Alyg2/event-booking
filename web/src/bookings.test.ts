import { describe, expect, it } from "vitest";
import { bookEvent, isBookable } from "./bookings";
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
    const calls: { url: string; method: string | undefined }[] = [];
    const booking = { id: 3, eventId: 7, status: "active", createdAt: "2029-06-01T00:00:00.000Z", cancelledAt: null };
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), method: init?.method });
      return new Response(JSON.stringify(booking), { status: 201 });
    };

    const result = await bookEvent(7, fetchFn);

    expect(calls).toEqual([{ url: "/v1/events/7/bookings", method: "POST" }]);
    expect(result).toEqual({ ok: true, status: 201, data: booking });
  });

  it("hands back the API's error, e.g. EVENT_FULL, for the page to show", async () => {
    const fetchFn: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { code: "EVENT_FULL", message: "The event is full" } }), { status: 409 });

    const result = await bookEvent(7, fetchFn);

    expect(result).toEqual({ ok: false, status: 409, code: "EVENT_FULL", message: "The event is full" });
  });
});
