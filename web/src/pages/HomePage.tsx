import { useEffect, useState } from "react";
import { appendPage, formatEventTime, listEvents, type PublicEvent } from "../events";
import { fetchHealth, type Health } from "../health";
import { Link } from "../Link";

type State =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  // nextCursor null = everything is shown. loadingMore disables the button
  // while a page is on its way, so a double click doesn't ask twice.
  | { kind: "loaded"; events: PublicEvent[]; nextCursor: string | null; loadingMore: boolean; moreError?: string };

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

// The first page of the list as last seen, shown at once when you come back
// while a fresh copy loads. Without it the page is empty for a moment, and
// the browser's back button has nothing to scroll back down to.
let lastSeen: State = { kind: "loading" };

// "/": upcoming events, soonest first, 20 at a time with "Load more".
export function HomePage() {
  const [state, setState] = useState<State>(lastSeen);
  // A one-line API health check at the bottom: the quick "is the deploy
  // alive?" signal (docs/todo-for-aly.md, issue 004).
  const [health, setHealth] = useState<Health | null>(null);

  useEffect(() => {
    void fetchHealth().then(setHealth);
  }, []);

  useEffect(() => {
    let current = true;
    void listEvents(null).then((result) => {
      if (!current) return;
      if (result.ok) {
        lastSeen = {
          kind: "loaded",
          events: result.data.data,
          nextCursor: result.data.nextCursor,
          loadingMore: false,
        };
        setState(lastSeen);
      } else {
        setState({ kind: "error", message: result.message });
      }
    });
    return () => {
      current = false;
    };
  }, []);

  async function loadMore() {
    if (state.kind !== "loaded" || state.nextCursor === null || state.loadingMore) return;
    setState({ ...state, loadingMore: true, moreError: undefined });
    const result = await listEvents(state.nextCursor);
    // The page after the last one shown: appended below, so the list never
    // jumps or repeats. On failure, keep what we have and let them retry.
    setState((previous) => {
      if (previous.kind !== "loaded") return previous;
      if (!result.ok) return { ...previous, loadingMore: false, moreError: result.message };
      return {
        kind: "loaded",
        events: appendPage(previous.events, result.data.data),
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
        <h2 id="upcoming" className="section-heading">
          Upcoming events
        </h2>
        {state.kind === "loading" && <p className="loading">Loading…</p>}
        {state.kind === "error" && <p role="alert">Could not load events: {state.message}</p>}
        {state.kind === "loaded" && (
          <>
            {state.events.length === 0 && (
              <div className="empty-state">
                <p className="empty-state-title">No upcoming events yet.</p>
                <p className="muted">Check back soon.</p>
              </div>
            )}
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
        {health?.status === "ok" && (
          <p className="health muted">
            API is up. Database: {health.db}. Redis: {health.redis}. Served by: {health.instance}.
          </p>
        )}
        {/* Not when the list failed too: one message about it is enough. */}
        {health?.status === "error" && state.kind === "loaded" && (
          <p role="alert">Parts of the site may not work right now. {health.message}</p>
        )}
      </section>
    </>
  );
}
