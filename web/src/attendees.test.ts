import { describe, expect, it } from "vitest";
import { appendAttendees, listAttendees, type Attendee } from "./attendees";

function recordingFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify(body), { status });
  };
  return { calls, fetchFn };
}

const attendee = (bookingId: number): Attendee => ({
  bookingId,
  displayName: `User ${bookingId}`,
  email: `user${bookingId}@example.com`,
  bookedAt: "2029-06-01T10:00:00.000Z",
});

describe("listAttendees", () => {
  it("asks for the first page of /v1/events/:id/attendees", async () => {
    const { calls, fetchFn } = recordingFetch(200, { data: [attendee(1)], nextCursor: null });

    const result = await listAttendees(7, null, fetchFn);

    expect(calls[0]?.url).toBe("/v1/events/7/attendees");
    expect(result).toEqual({ ok: true, status: 200, data: { data: [attendee(1)], nextCursor: null } });
  });

  it("sends the cursor of the page before, URL-encoded", async () => {
    const { calls, fetchFn } = recordingFetch(200, { data: [], nextCursor: null });

    await listAttendees(7, "ab+c/=", fetchFn);

    expect(calls[0]?.url).toBe("/v1/events/7/attendees?cursor=ab%2Bc%2F%3D");
  });

  it("passes a 403 through as an error result", async () => {
    const { fetchFn } = recordingFetch(403, { error: { code: "FORBIDDEN", message: "Only the organizer..." } });

    expect(await listAttendees(7, null, fetchFn)).toMatchObject({ ok: false, status: 403, code: "FORBIDDEN" });
  });
});

describe("appendAttendees", () => {
  it("puts the next page after the attendees already shown, skipping repeats", () => {
    expect(appendAttendees([attendee(1), attendee(2)], [attendee(2), attendee(3)]).map((a) => a.bookingId)).toEqual([
      1, 2, 3,
    ]);
  });
});
