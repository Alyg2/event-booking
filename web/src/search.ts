// The home page's search: what the form holds, how it is written in the page's
// URL, and what we ask the API for.

// Exactly what is in the form's inputs, all text. "" = not set. A date is
// "2027-01-10", as <input type="date"> has it: a day, with no timezone.
export type EventFilters = { q: string; from: string; to: string };

export const NO_FILTERS: EventFilters = { q: "", from: "", to: "" };

// The page's query string ("?q=jazz&from=2027-01-10") as filters. The URL may
// come from anyone, so a date that isn't a real day counts as not set.
export function filtersFromUrl(search: string): EventFilters {
  const params = new URLSearchParams(search);
  const day = (name: string) => {
    const value = params.get(name) ?? "";
    return startOfDay(value) ? value : "";
  };
  return { q: (params.get("q") ?? "").trim(), from: day("from"), to: day("to") };
}

// The reverse: "" without filters, so the plain home page stays "/".
export function filtersToUrl({ q, from, to }: EventFilters): string {
  const params = new URLSearchParams();
  if (q.trim() !== "") params.set("q", q.trim());
  if (from !== "") params.set("from", from);
  if (to !== "") params.set("to", to);
  const search = params.toString();
  return search === "" ? "" : `?${search}`;
}

// The filters as GET /v1/events takes them: from and to are instants there.
export type EventQuery = { q?: string; from?: string; to?: string };

// Turns the viewer's days into instants. "From the 10th to the 12th" means
// from midnight at the start of the 10th to midnight at the end of the 12th,
// where the viewer is.
//
// Past events never show: a missing from, or one of today or earlier, becomes
// `now`. That makes the answer different at every call, so call this once per
// search and use the same query for its next pages: the API refuses a cursor
// that comes with other dates than the ones that made it.
export function toEventQuery(
  filters: EventFilters,
  now: Date,
): { ok: true; query: EventQuery } | { ok: false; problem: string } {
  const query: EventQuery = {};
  if (filters.q !== "") query.q = filters.q;

  const from = startOfDay(filters.from);
  // The API's to is exclusive: the first moment that is not included.
  const to = startOfDay(filters.to, 1);
  // No dates: the API lists upcoming events by itself, from its cache.
  if (!from && !to) return { ok: true, query };

  if (from && to && from >= to) return { ok: false, problem: "The “to” date is before the “from” date." };
  if (to && to <= now) return { ok: false, problem: "The “to” date is in the past." };

  query.from = (from && from > now ? from : now).toISOString();
  if (to) query.to = to.toISOString();
  return { ok: true, query };
}

const DAY = /^([12]\d{3})-(\d{2})-(\d{2})$/;

// Midnight at the start of the day, or of the day `daysLater`, in the viewer's
// timezone. null = not a real day. Counting in calendar days, not in steps of
// 24 hours, is what keeps this right when the clocks change: that day lasts 23
// or 25 hours.
function startOfDay(value: string, daysLater = 0): Date | null {
  const match = DAY.exec(value);
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number) as [number, number, number];
  // new Date quietly rolls 30 February over to 2 March: refuse that.
  const date = new Date(year, month - 1, day);
  if (date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return new Date(year, month - 1, day + daysLater);
}
