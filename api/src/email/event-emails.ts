import { oneLine, type Email } from "./sender.js";

// The kinds of email the outbox can hold (see migration 0008).
export type EventEmailKind = "event_changed" | "event_cancelled";

type EventDetails = { id: number; title: string; location: string; startsAt: Date };

// We don't store people's timezones, so the email uses UTC and says so.
const utcTime = new Intl.DateTimeFormat("en-GB", { dateStyle: "full", timeStyle: "short", timeZone: "UTC" });

// The email about an event, as it is now.
//
// The title and the place are typed by the organizer, a stranger to us and to
// the reader. So each stays on one line (oneLine) behind a label of ours, can't
// add paragraphs that look like ours, and the email says who wrote them.
export function eventEmail(kind: EventEmailKind, event: EventDetails, appUrl: string): Omit<Email, "to"> {
  const title = oneLine(event.title);
  const details = `Event: ${title}
When: ${utcTime.format(event.startsAt)} UTC
Where: ${oneLine(event.location)}`;
  const link = `${appUrl}/events/${event.id}`;
  const footer = `You get this email because you booked this event on Event booking. Its name and
place were written by the event's organizer, not by us.
`;

  if (kind === "event_cancelled") {
    return {
      subject: `Cancelled: ${title}`,
      text: `An event you booked was cancelled by its organizer. It would have been:

${details}

You don't need to do anything. The event's page:

${link}

${footer}`,
    };
  }
  return {
    subject: `New time or place: ${title}`,
    text: `The time or place of an event you booked has changed. It is now:

${details}

The event's page shows the time in your own timezone:

${link}

You still have your seat. If you can't come any more, please cancel your booking
on that page, so that someone else can have it.

${footer}`,
  };
}
