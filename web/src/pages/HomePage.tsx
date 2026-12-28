import { useEffect, useRef, useState, type FormEvent } from "react";
import { appendPage, formatEventTime, listEvents, type PublicEvent } from "../events";
import { Link } from "../Link";
import { navigate } from "../router";
import { filtersFromUrl, filtersToUrl, NO_FILTERS, toEventQuery, type EventFilters, type EventQuery } from "../search";

// Every state says which search it belongs to (filtersToUrl: "" or
// "?q=jazz"), so one search's events are never shown for another.
type State = { searchKey: string } & (
  | { kind: "loading" }
  | { kind: "error"; message: string }
  // query is what we asked the API for; "Load more" must send the same again.
  // nextCursor null = everything is shown. loadingMore disables the button
  // while a page is on its way, so a double click doesn't ask twice.
  | {
      kind: "loaded";
      query: EventQuery;
      events: PublicEvent[];
      nextCursor: string | null;
      loadingMore: boolean;
      moreError?: string;
    }
);

// The calendar-style date on a card, in the viewer's own timezone. Hidden
// from screen readers: the full date is always written next to it.
export function DateBadge({ startsAt }: { startsAt: string }) {
  const date = new Date(startsAt);
  return (
    <div className="date-badge" aria-hidden="true">
      <span className="date-badge-month">{date.toLocaleDateString(undefined, { month: "short" })}</span>
      <span className="date-badge-day">{date.getDate()}</span>
    </div>
  );
}

// How full an event is: the bar fills up as seats are booked, and turns
// warning-coloured when a fifth of the seats or fewer are left. Hidden from
// screen readers: the same numbers are always written next to it.
export function SeatsBar({ seatsLeft, totalSeats }: { seatsLeft: number; totalSeats: number }) {
  const nearlyFull = seatsLeft <= totalSeats * 0.2;
  const percentBooked = ((totalSeats - seatsLeft) / totalSeats) * 100;
  return (
    <div className={nearlyFull ? "seats-bar seats-bar-warning" : "seats-bar"} aria-hidden="true">
      <div className="seats-bar-fill" style={{ width: `${percentBooked}%` }} />
    </div>
  );
}

// One line above the cards. The API gives no total, so while there are more
// pages we only say how many are shown.
function outcome(searchKey: string, shown: number, hasMore: boolean): string {
  if (searchKey === "") return "Soonest first.";
  if (hasMore) return `Showing the first ${shown} events that match.`;
  return shown === 1 ? "1 event matches." : `${shown} events match.`;
}

// The first page of the last search that worked, shown at once when you come
// back while a fresh copy loads. Without it the page is empty for a moment, and
// the browser's back button has nothing to scroll back down to.
let lastSeen: State = { kind: "loading", searchKey: "" };

// "/": upcoming events, soonest first, 20 at a time with "Load more".
// "/?q=jazz&from=2027-01-10&to=2027-01-12": only those that match. The URL is
// what decides which events are shown; the form only changes the URL. That is
// why a search can be shared, and why reload, Back and Forward work.
export function HomePage({ search }: { search: string }) {
  const filters = filtersFromUrl(search);
  // One spelling per search, whatever else is in the URL: "" = no filters.
  const searchKey = filtersToUrl(filters);
  const [latest, setLatest] = useState<State>(lastSeen);
  // Right after the search changes, `latest` still holds the previous one.
  const state: State = latest.searchKey === searchKey ? latest : { kind: "loading", searchKey };

  // What is typed in the form, which isn't in the URL until you press Search.
  const [draft, setDraft] = useState(filters);
  // Goes up with every press of Search or Clear, so searching for the same
  // thing again asks the server again.
  const [submits, setSubmits] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const scrollToResults = useRef(false);

  // The URL changed (a search, Back, the logo...): the form shows what it says.
  useEffect(() => setDraft(filters), [searchKey]);

  useEffect(() => {
    const resolved = toEventQuery(filters, new Date());
    if (!resolved.ok) {
      setLatest({ kind: "error", searchKey, message: resolved.problem });
      return;
    }
    const { query } = resolved;
    // Answers can arrive in another order than we asked. When a newer search
    // starts, the cleanup below makes this one ignore its answer.
    let current = true;
    void listEvents({ query, cursor: null }).then((result) => {
      if (!current) return;
      if (result.ok) {
        const { data: events, nextCursor } = result.data;
        lastSeen = { kind: "loaded", searchKey, query, events, nextCursor, loadingMore: false };
        setLatest(lastSeen);
      } else {
        setLatest({ kind: "error", searchKey, message: `Could not load events: ${result.message}` });
      }
    });
    return () => {
      current = false;
    };
  }, [searchKey, submits]);

  // Once a search has its answer, put the form at the top of the window with
  // the events below it. Not earlier: while loading, the page is too short.
  useEffect(() => {
    if (!scrollToResults.current || state.kind === "loading") return;
    scrollToResults.current = false;
    heading.current?.scrollIntoView();
  }, [latest]);

  function show(next: EventFilters) {
    setDraft(next);
    setSubmits((count) => count + 1);
    scrollToResults.current = true;
    navigate(`/${filtersToUrl(next)}`, { keepScroll: true });
    // Focus goes to the heading above the form. That closes a phone's keyboard,
    // which would cover the results, tells screen readers where they are, and
    // keeps keyboard users in place when the Clear button they used goes away.
    heading.current?.focus({ preventScroll: true });
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    show(draft);
  }

  async function loadMore() {
    if (state.kind !== "loaded" || state.nextCursor === null || state.loadingMore) return;
    const waiting: State = { ...state, loadingMore: true, moreError: undefined };
    setLatest(waiting);
    const result = await listEvents({ query: state.query, cursor: state.nextCursor });
    // The page after the last one shown: appended below, so the list never
    // jumps or repeats. On failure, keep what we have and let them retry.
    // If anything else was put on the screen meanwhile, this page is too late.
    setLatest((shown) => {
      if (shown !== waiting) return shown;
      if (!result.ok) return { ...waiting, loadingMore: false, moreError: result.message };
      return {
        ...waiting,
        events: appendPage(waiting.events, result.data.data),
        nextCursor: result.data.nextCursor,
        loadingMore: false,
      };
    });
  }

  return (
    <>
      <section className="hero">
        <div className="hero-inner">
          <h1>Find an event worth going out for.</h1>
          <p>Meetups, workshops and nights out. Book a seat in seconds, or host an event of your own.</p>
          <div className="hero-actions">
            <a href="#upcoming" className="button-link button-accent">
              Browse events
            </a>
            <Link to="/my-events" className="button-link button-ghost">
              Host an event
            </Link>
          </div>
        </div>
      </section>
      <section>
        {/* tabIndex -1: focusable from code (show), but not with the Tab key. */}
        <h2 id="upcoming" className="section-heading" ref={heading} tabIndex={-1}>
          {searchKey === "" ? "Upcoming events" : "Search results"}
        </h2>
        <form className="search-form" role="search" aria-label="Events" onSubmit={handleSubmit}>
          <label className="search-text">
            Search
            <input
              type="search"
              value={draft.q}
              onChange={(event) => setDraft({ ...draft, q: event.target.value })}
              maxLength={100}
              placeholder="Title, description or place"
            />
          </label>
          {/* max: without it, browsers accept years of up to six digits. */}
          <label>
            From
            <input
              type="date"
              value={draft.from}
              onChange={(event) => setDraft({ ...draft, from: event.target.value })}
              max="2999-12-31"
            />
          </label>
          <label>
            To
            <input
              type="date"
              value={draft.to}
              onChange={(event) => setDraft({ ...draft, to: event.target.value })}
              max="2999-12-31"
            />
          </label>
          <div className="search-actions">
            <button type="submit" className="button-primary">
              Search
            </button>
            {/* reset also empties a half-typed date, which React never sees. */}
            <button type="reset" onClick={() => show(NO_FILTERS)}>
              Clear
            </button>
          </div>
        </form>
        {state.kind === "loading" && <p className="loading">Loading…</p>}
        {state.kind === "error" && <p role="alert">{state.message}</p>}
        {/* aria-live: screen readers read out what appears in here. The element
            itself has to be there before its text changes, so it always is. */}
        <div aria-live="polite">
          {state.kind === "loaded" && state.events.length > 0 && (
            <p className="search-outcome muted">{outcome(searchKey, state.events.length, state.nextCursor !== null)}</p>
          )}
          {state.kind === "loaded" && state.events.length === 0 && (
            <div className="empty-state">
              {searchKey === "" ? (
                <>
                  <p className="empty-state-title">No upcoming events yet.</p>
                  <p className="muted">Check back soon.</p>
                </>
              ) : (
                <>
                  <p className="empty-state-title">No events match your search.</p>
                  <p className="muted">Try fewer words or other dates.</p>
                  <button type="button" onClick={() => show(NO_FILTERS)}>
                    Clear search
                  </button>
                </>
              )}
            </div>
          )}
        </div>
        {state.kind === "loaded" && (
          <>
            <ul className="event-list event-grid">
              {state.events.map((event) => (
                <li key={event.id} className="event-card">
                  <DateBadge startsAt={event.startsAt} />
                  <div className="event-card-body">
                    <h3 className="event-card-title">
                      <Link to={`/events/${event.id}`}>{event.title}</Link>{" "}
                      {event.status === "cancelled" && <span className="badge badge-cancelled">Cancelled</span>}
                    </h3>
                    <p className="event-card-meta">{event.location}</p>
                    {/* startsAt is UTC; shown in the viewer's own timezone. */}
                    <p className="event-card-meta">
                      <time dateTime={event.startsAt}>{formatEventTime(event.startsAt)}</time>
                    </p>
                    <div className="seats">
                      <SeatsBar seatsLeft={event.seatsLeft} totalSeats={event.totalSeats} />
                      {event.seatsLeft} of {event.totalSeats} seats left
                    </div>
                  </div>
                </li>
              ))}
            </ul>
            {state.moreError && <p role="alert">Could not load more: {state.moreError}</p>}
            {state.nextCursor !== null && (
              <button type="button" className="load-more" onClick={() => void loadMore()} disabled={state.loadingMore}>
                {state.loadingMore ? "Loading…" : "Load more"}
              </button>
            )}
          </>
        )}
      </section>
    </>
  );
}
