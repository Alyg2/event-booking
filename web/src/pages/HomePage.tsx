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

// "/": upcoming events, soonest first, 20 at a time with "Load more".
export function HomePage() {
  const [state, setState] = useState<State>({ kind: "loading" });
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
        setState({ kind: "loaded", events: result.data.data, nextCursor: result.data.nextCursor, loadingMore: false });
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
    <section>
      <h2>Upcoming events</h2>
      {state.kind === "loading" && <p className="muted">Loading…</p>}
      {state.kind === "error" && <p role="alert">Could not load events: {state.message}</p>}
      {state.kind === "loaded" && (
        <>
          {state.events.length === 0 && <p className="muted">No upcoming events yet.</p>}
          <ul className="event-list">
            {state.events.map((event) => (
              <li key={event.id}>
                <Link to={`/events/${event.id}`}>{event.title}</Link>{" "}
                {event.status === "cancelled" && <span className="badge badge-cancelled">Cancelled</span>}
                <div className="muted">
                  {/* startsAt is UTC; shown in the viewer's own timezone. */}
                  <time dateTime={event.startsAt}>{formatEventTime(event.startsAt)}</time> · {event.location} ·{" "}
                  {event.seatsLeft} of {event.totalSeats} seats left
                </div>
              </li>
            ))}
          </ul>
          {state.moreError && <p role="alert">Could not load more: {state.moreError}</p>}
          {state.nextCursor !== null && (
            <button type="button" onClick={() => void loadMore()} disabled={state.loadingMore}>
              {state.loadingMore ? "Loading…" : "Load more"}
            </button>
          )}
        </>
      )}
      {health?.status === "ok" && (
        <p className="muted">
          API is up. Database: {health.db}. Redis: {health.redis}. Served by: {health.instance}.
        </p>
      )}
      {health?.status === "error" && <p role="alert">API problem: {health.message}</p>}
    </section>
  );
}
