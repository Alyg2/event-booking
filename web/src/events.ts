import { apiRequest, type ApiResult } from "./api";
import type { EventQuery } from "./search";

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

// One page of a list endpoint. nextCursor null = this was the last page.
export type ListPage<T> = { data: T[]; nextCursor: string | null };

// GET /v1/events: the events that match, soonest first ({} = all upcoming
// ones). cursor null = the first page; otherwise the nextCursor of the page
// before, with the same query.
export function listEvents(
  { query, cursor }: { query: EventQuery; cursor: string | null },
  fetchFn?: typeof fetch,
): Promise<ApiResult<ListPage<PublicEvent>>> {
  const params = new URLSearchParams(query);
  if (cursor !== null) params.set("cursor", cursor);
  const search = params.toString();
  return apiRequest<ListPage<PublicEvent>>(`/v1/events${search && `?${search}`}`, { fetchFn });
}

// "Load more": put the next page after the events already shown. The API's
// cursor already prevents repeats; this is a belt-and-braces guard (e.g. a
// double click that appends the same page twice), so an event is never
// shown twice and React never sees two rows with the same key.
export function appendPage<T extends { id: number }>(shown: T[], next: T[]): T[] {
  const seen = new Set(shown.map((item) => item.id));
  return [...shown, ...next.filter((item) => !seen.has(item.id))];
}

// GET /v1/me/events: the logged-in user's events (cancelled and past ones
// too), newest start first. Same paging as listEvents.
export function listMyEvents(cursor: string | null, fetchFn?: typeof fetch): Promise<ApiResult<ListPage<PublicEvent>>> {
  const query = cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`;
  return apiRequest<ListPage<PublicEvent>>(`/v1/me/events${query}`, { fetchFn });
}

// POST /v1/events/:id/cancel. Safe to repeat: a second cancel is 200 with
// the same event.
export function cancelEvent(id: number, fetchFn?: typeof fetch): Promise<ApiResult<PublicEvent>> {
  return apiRequest<PublicEvent>(`/v1/events/${id}/cancel`, { method: "POST", fetchFn });
}

// Put the server's latest copy of one event into a list, in place (e.g.
// after cancelling it), without reloading the whole list.
export function replaceEvent<T extends { id: number }>(shown: T[], updated: T): T[] {
  return shown.map((item) => (item.id === updated.id ? updated : item));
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

// What the event form holds: exactly what is in its inputs, all text.
export type EventFormValues = {
  title: string;
  description: string;
  location: string;
  startsAt: string; // the viewer's local time, as <input type="datetime-local"> has it
  totalSeats: string;
};

export const EMPTY_EVENT_FORM: EventFormValues = {
  title: "",
  description: "",
  location: "",
  startsAt: "",
  totalSeats: "",
};

// The form pre-filled with an event, for the edit screen.
export function eventFormValues(
  event: Pick<PublicEvent, "title" | "description" | "location" | "startsAt" | "totalSeats">,
): EventFormValues {
  const { title, description, location, startsAt, totalSeats } = event;
  return { title, description, location, startsAt: isoToLocalInput(startsAt), totalSeats: String(totalSeats) };
}

// The reverse of localInputToIso, to the minute: "2027-01-15T18:30:00.000Z"
// becomes "2027-01-15T19:30" for a viewer in Paris in winter.
function isoToLocalInput(iso: string): string {
  const date = new Date(iso);
  const two = (n: number) => String(n).padStart(2, "0");
  const day = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  return `${day}T${two(date.getHours())}:${two(date.getMinutes())}`;
}

// The body of the PATCH: only the fields the organizer changed. Sending the
// others back too could undo a change made meanwhile in another tab, and a
// start time that lost its seconds in the form would count as a new time and
// tell every attendee the event was "Updated".
export function editedFields(before: EventFormValues, after: EventFormValues): Partial<CreateEventInput> {
  const changes: Partial<CreateEventInput> = {};
  if (after.title !== before.title) changes.title = after.title;
  if (after.description !== before.description) changes.description = after.description;
  if (after.location !== before.location) changes.location = after.location;
  if (after.startsAt !== before.startsAt) changes.startsAt = localInputToIso(after.startsAt) ?? "";
  if (after.totalSeats !== before.totalSeats) changes.totalSeats = Number(after.totalSeats);
  return changes;
}

// PATCH /v1/events/:id, organizer only.
export function editEvent(
  id: number,
  changes: Partial<CreateEventInput>,
  fetchFn?: typeof fetch,
): Promise<ApiResult<PublicEvent>> {
  return apiRequest<PublicEvent>(`/v1/events/${id}`, { method: "PATCH", body: changes, fetchFn });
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
