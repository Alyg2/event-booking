import { describe, expect, it } from "vitest";
import {
  appendPage,
  cancelEvent,
  createEvent,
  editEvent,
  editedFields,
  eventFormValues,
  formatEventTime,
  getEvent,
  listEvents,
  listMyEvents,
  localInputToIso,
  replaceEvent,
  type PublicEvent,
} from "./events";

describe("editing an event", () => {
  // Built from local parts, so the test passes in any timezone. The seconds
  // can't be shown by the form.
  const startsAt = new Date(2027, 0, 5, 9, 7, 42).toISOString();
  const stored = { title: "Gig", description: "Loud", location: "Hall", startsAt, totalSeats: 10 };
  const values = eventFormValues(stored);

  it("fills the form with the event, the time in the viewer's timezone", () => {
    expect(values).toEqual({
      title: "Gig",
      description: "Loud",
      location: "Hall",
      startsAt: "2027-01-05T09:07",
      totalSeats: "10",
    });
  });

  it("sends only the fields that changed", () => {
    expect(editedFields(values, { ...values, location: "Park", totalSeats: "12" })).toEqual({
      location: "Park",
      totalSeats: 12,
    });
    expect(editedFields(values, { ...values, startsAt: "2027-01-05T10:00" })).toEqual({
      startsAt: new Date(2027, 0, 5, 10, 0).toISOString(),
    });
  });

  it("leaves an untouched start time alone, so attendees aren't told it was updated", () => {
    expect(editedFields(values, { ...values, title: "Big gig" })).toEqual({ title: "Big gig" });
    expect(editedFields(values, values)).toEqual({});
  });

  it("can clear the description", () => {
    expect(editedFields(values, { ...values, description: "" })).toEqual({ description: "" });
  });

  it("PATCHes /v1/events/:id with the changes", async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response("{}", { status: 200 });
    };

    await editEvent(7, { title: "Big gig" }, fetchFn);

    expect(calls[0]?.url).toBe("/v1/events/7");
    expect(calls[0]?.init?.method).toBe("PATCH");
    expect(calls[0]?.init?.body).toBe('{"title":"Big gig"}');
  });
});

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

describe("listEvents", () => {
  function recordingFetch() {
    const urls: string[] = [];
    const fetchFn: typeof fetch = async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ data: [], nextCursor: null }), { status: 200 });
    };
    return { urls, fetchFn };
  }

  it("asks for the first page of /v1/events without a cursor", async () => {
    const { urls, fetchFn } = recordingFetch();

    const result = await listEvents({ query: {}, cursor: null }, fetchFn);

    expect(urls).toEqual(["/v1/events"]);
    expect(result).toEqual({ ok: true, status: 200, data: { data: [], nextCursor: null } });
  });

  it("passes the cursor, URL-encoded", async () => {
    const { urls, fetchFn } = recordingFetch();

    await listEvents({ query: {}, cursor: "ab_c-1" }, fetchFn);
    await listEvents({ query: {}, cursor: "a+b/c=" }, fetchFn);

    expect(urls).toEqual(["/v1/events?cursor=ab_c-1", "/v1/events?cursor=a%2Bb%2Fc%3D"]);
  });

  it("adds the search, for the first page and for the next ones", async () => {
    const { urls, fetchFn } = recordingFetch();
    const query = { q: "rock & roll", from: "2027-01-09T23:00:00.000Z", to: "2027-01-12T23:00:00.000Z" };

    await listEvents({ query, cursor: null }, fetchFn);
    await listEvents({ query: { q: "jazz" }, cursor: "abc" }, fetchFn);

    expect(urls).toEqual([
      "/v1/events?q=rock+%26+roll&from=2027-01-09T23%3A00%3A00.000Z&to=2027-01-12T23%3A00%3A00.000Z",
      "/v1/events?q=jazz&cursor=abc",
    ]);
  });
});

describe("appendPage", () => {
  const event = (id: number) => ({ id }) as PublicEvent;

  it("adds the next page after what is already shown, in order", () => {
    expect(appendPage([event(1), event(2)], [event(3), event(4)]).map((e) => e.id)).toEqual([1, 2, 3, 4]);
  });

  it("never shows an event twice, e.g. if the same page is appended twice", () => {
    const shown = appendPage([event(1), event(2)], [event(2), event(3)]);

    expect(shown.map((e) => e.id)).toEqual([1, 2, 3]);
    expect(appendPage(shown, [event(2), event(3)]).map((e) => e.id)).toEqual([1, 2, 3]);
  });

  it("returns a new array, leaving the old one untouched (React state)", () => {
    const shown = [event(1)];

    expect(appendPage(shown, [event(2)])).not.toBe(shown);
    expect(shown).toHaveLength(1);
  });
});

describe("My events API calls", () => {
  function recordingFetch(body: unknown) {
    const calls: { url: string; method: string | undefined }[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), method: init?.method });
      return new Response(JSON.stringify(body), { status: 200 });
    };
    return { calls, fetchFn };
  }

  it("listMyEvents asks for /v1/me/events, with the cursor URL-encoded when there is one", async () => {
    const { calls, fetchFn } = recordingFetch({ data: [], nextCursor: null });

    const result = await listMyEvents(null, fetchFn);
    await listMyEvents("a+b/c=", fetchFn);

    expect(calls.map((call) => call.url)).toEqual(["/v1/me/events", "/v1/me/events?cursor=a%2Bb%2Fc%3D"]);
    expect(result).toEqual({ ok: true, status: 200, data: { data: [], nextCursor: null } });
  });

  it("cancelEvent POSTs to /v1/events/:id/cancel", async () => {
    const { calls, fetchFn } = recordingFetch({ id: 7, status: "cancelled" });

    const result = await cancelEvent(7, fetchFn);

    expect(calls).toEqual([{ url: "/v1/events/7/cancel", method: "POST" }]);
    expect(result).toMatchObject({ ok: true, data: { id: 7, status: "cancelled" } });
  });
});

describe("replaceEvent", () => {
  const event = (id: number, status: PublicEvent["status"] = "scheduled") => ({ id, status }) as PublicEvent;

  it("swaps in the updated event at the same position", () => {
    const shown = [event(1), event(2), event(3)];

    const next = replaceEvent(shown, event(2, "cancelled"));

    expect(next.map((e) => [e.id, e.status])).toEqual([
      [1, "scheduled"],
      [2, "cancelled"],
      [3, "scheduled"],
    ]);
    expect(next).not.toBe(shown);
    expect(shown[1]?.status).toBe("scheduled");
  });

  it("leaves the list unchanged if the event isn't in it", () => {
    expect(replaceEvent([event(1)], event(9)).map((e) => e.id)).toEqual([1]);
  });
});
