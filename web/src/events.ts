import { apiRequest, type ApiResult } from "./api";

// What GET /v1/events/:id returns. Timestamps are ISO 8601 UTC strings.
export type PublicEvent = {
  id: number;
  organizer: { id: number; displayName: string };
  title: string;
  description: string;
  location: string;
  startsAt: string;
  totalSeats: number;
  seatsLeft: number;
  status: "scheduled" | "cancelled";
  version: number;
  detailsChangedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CreateEventInput = {
  title: string;
  description: string;
  location: string;
  startsAt: string; // ISO 8601 instant with Z, see localInputToIso
  totalSeats: number;
};

export function getEvent(id: string, fetchFn?: typeof fetch): Promise<ApiResult<PublicEvent>> {
  return apiRequest<PublicEvent>(`/v1/events/${encodeURIComponent(id)}`, { fetchFn });
}

export function createEvent(input: CreateEventInput, fetchFn?: typeof fetch): Promise<ApiResult<PublicEvent>> {
  return apiRequest<PublicEvent>("/v1/events", { method: "POST", body: input, fetchFn });
}

// <input type="datetime-local"> gives "2027-01-15T19:30": a wall-clock time
// with no timezone. The API refuses that (it never guesses), so we say what
// we mean: "19:30 where this browser is", turned into a UTC instant like
// "2027-01-15T18:30:00.000Z" (for a viewer in Paris in winter).
// We build the Date from its parts instead of new Date(string), because
// date-string parsing rules are easy to get wrong. null = not a valid value.
const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

export function localInputToIso(value: string): string | null {
  const match = LOCAL_DATE_TIME.exec(value);
  if (!match) return null;
  // Seconds are optional in the input; a missing group means 0.
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map((part) => Number(part ?? 0)) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (hour > 23 || minute > 59 || second > 59) return null;
  const date = new Date(year, month - 1, day, hour, minute, second);
  // new Date quietly rolls 30 February over to 2 March: refuse that. (The
  // hour may move in a daylight-saving gap, e.g. 02:30 on the night clocks
  // jump to 03:00; the browser picks the real time, which is fine.)
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date.toISOString();
}

// An instant shown in the viewer's own timezone and language, e.g.
// "Friday 15 January 2027 at 19:30 CET". The options are for tests; the app
// passes none, so the browser's locale and timezone are used.
export function formatEventTime(iso: string, options: { locale?: string; timeZone?: string } = {}): string {
  return new Intl.DateTimeFormat(options.locale, {
    dateStyle: "full",
    timeStyle: "short",
    timeZone: options.timeZone,
  })
    .format(new Date(iso))
    .concat(" ", timeZoneName(iso, options));
}

// dateStyle/timeStyle can't be combined with timeZoneName, so the zone's
// short name ("CET", "GMT+9") is worked out separately.
function timeZoneName(iso: string, { locale, timeZone }: { locale?: string; timeZone?: string }): string {
  const parts = new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: "short" }).formatToParts(new Date(iso));
  return parts.find((part) => part.type === "timeZoneName")?.value ?? "";
}
