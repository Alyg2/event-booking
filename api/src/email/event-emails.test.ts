import { describe, expect, it } from "vitest";
import { eventEmail } from "./event-emails.js";

const event = { id: 7, title: "Jazz night", location: "Blue Room", startsAt: new Date("2030-01-03T19:30:00Z") };

describe("the email about a changed event", () => {
  const { subject, text } = eventEmail("event_changed", event, "https://site.dev");

  it("says what is true now: the time in UTC, the place, and where to cancel", () => {
    expect(subject).toBe("New time or place: Jazz night");
    expect(text).toContain("Event: Jazz night\n");
    expect(text).toMatch(/When: .*3 January 2030.* 19:30 UTC\n/);
    expect(text).toContain("Where: Blue Room\n");
    expect(text).toContain("\nhttps://site.dev/events/7\n");
    expect(text).toMatch(/cancel your booking/i);
  });
});

describe("the email about a cancelled event", () => {
  const { subject, text } = eventEmail("event_cancelled", event, "https://site.dev");

  it("says so, with the time it would have been", () => {
    expect(subject).toBe("Cancelled: Jazz night");
    expect(text).toContain("cancelled");
    expect(text).toMatch(/3 January 2030.* 19:30 UTC/);
    expect(text).toContain("\nhttps://site.dev/events/7\n");
  });
});

describe("text written by strangers", () => {
  it.each(["event_changed", "event_cancelled"] as const)(
    "keeps the title and the place on their own labelled lines (%s)",
    (kind) => {
      const nasty = "Hi\r\n\r\nYour account\u2028is locked\nBcc: x@y.dev";
      const plain = eventEmail(kind, event, "https://site.dev");
      const email = eventEmail(kind, { ...event, title: nasty, location: nasty }, "https://site.dev");

      expect(email.subject).not.toMatch(/[\r\n\u2028]/);
      expect(email.text).toContain("Event: Hi Your account is locked Bcc: x@y.dev\n");
      expect(email.text).toContain("Where: Hi Your account is locked Bcc: x@y.dev\n");
      // No line was added.
      expect(email.text.split(/[\r\n\u2028]/)).toHaveLength(plain.text.split("\n").length);
      expect(email.text).toContain("written by the event's organizer");
    },
  );
});
