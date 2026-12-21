import { describe, expect, it } from "vitest";
import { createEvent, formatEventTime, getEvent, localInputToIso } from "./events";

describe("localInputToIso", () => {
  it("reads a datetime-local value as the viewer's local time and returns a UTC instant", () => {
    // new Date(y, monthIndex, d, h, m) is local time by definition, whatever
    // timezone the test machine is in.
    expect(localInputToIso("2027-01-15T19:30")).toBe(new Date(2027, 0, 15, 19, 30).toISOString());
    expect(localInputToIso("2027-01-15T19:30")).toMatch(/Z$/);
  });

  it("keeps seconds when the input has them", () => {
    expect(localInputToIso("2027-01-15T19:30:45")).toBe(new Date(2027, 0, 15, 19, 30, 45).toISOString());
  });

  it("returns null for an empty or malformed value", () => {
    for (const value of ["", "2027-01-15", "19:30", "2027-13-01T10:00", "2027-02-30T10:00", "nonsense"]) {
      expect(localInputToIso(value), value).toBeNull();
    }
  });
});

describe("formatEventTime", () => {
  it("shows the same instant in whichever timezone the viewer is in", () => {
    const instant = "2027-01-15T18:30:00.000Z";

    expect(formatEventTime(instant, { locale: "en-GB", timeZone: "Europe/London" })).toMatch(/18:30/);
    expect(formatEventTime(instant, { locale: "en-GB", timeZone: "Asia/Tokyo" })).toMatch(/03:30/);
    expect(formatEventTime(instant, { locale: "en-GB", timeZone: "Asia/Tokyo" })).toMatch(/16 January 2027/);
  });

  it("names the timezone, so nobody misreads it", () => {
    expect(formatEventTime("2027-01-15T18:30:00.000Z", { locale: "en-GB", timeZone: "Asia/Tokyo" })).toMatch(
      /GMT\+9|JST/,
    );
  });
});

describe("event API calls", () => {
  function recordingFetch(status: number, body: unknown) {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify(body), { status });
    };
    return { calls, fetchFn };
  }

  it("getEvent asks for /v1/events/:id, encoding the id", async () => {
    const { calls, fetchFn } = recordingFetch(404, { error: { code: "EVENT_NOT_FOUND", message: "Event not found" } });

    const result = await getEvent("a/b", fetchFn);

    expect(calls[0]?.url).toBe("/v1/events/a%2Fb");
    expect(result).toMatchObject({ ok: false, status: 404, code: "EVENT_NOT_FOUND" });
  });

  it("createEvent POSTs the input as JSON", async () => {
    const { calls, fetchFn } = recordingFetch(201, { id: 7 });
    const input = { title: "Gig", description: "", location: "Hall", startsAt: "2027-01-15T18:30:00.000Z", totalSeats: 5 };

    const result = await createEvent(input, fetchFn);

    expect(calls[0]?.url).toBe("/v1/events");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual(input);
    expect(result).toEqual({ ok: true, status: 201, data: { id: 7 } });
  });
});
