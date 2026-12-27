import { useEffect, useState, type FormEvent } from "react";
import { appendAttendees, listAttendees, type Attendee } from "../attendees";
import type { User } from "../auth";
import {
  appendPage,
  cancelEvent,
  createEvent,
  formatEventTime,
  listMyEvents,
  localInputToIso,
  replaceEvent,
  type PublicEvent,
} from "../events";
import { Link } from "../Link";
import { navigate } from "../router";
import { DateBadge, SeatsBar } from "./HomePage";

type Props = { user: User | null; sessionChecked: boolean };

// /my-events: the create form, then your events (newest date first, with
// cancelled and past ones), a Cancel button and a "Show attendees" toggle
// on each.
export function MyEventsPage({ user, sessionChecked }: Props) {
  if (!sessionChecked) return <p className="loading">Loading…</p>;
  if (!user) {
    return (
      <section>
        <div className="page-heading">
          <h1>My events</h1>
        </div>
        <p className="empty-state">
          <span>
            <Link to="/login">Log in</Link> to create and manage events.
          </span>
        </p>
      </section>
    );
  }
  return (
    <section>
      <div className="page-heading">
        <h1>My events</h1>
      </div>
      <div className="my-events-layout">
        <CreateEventForm />
        <MyEventsList />
      </div>
    </section>
  );
}

type ListState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "loaded"; events: PublicEvent[]; nextCursor: string | null; loadingMore: boolean; moreError?: string };

function MyEventsList() {
  const [state, setState] = useState<ListState>({ kind: "loading" });
  // Ids being cancelled right now (button disabled), and the last error
  // per event, shown next to it.
  const [cancelling, setCancelling] = useState<ReadonlySet<number>>(new Set());
  const [cancelErrors, setCancelErrors] = useState<Record<number, string>>({});

  useEffect(() => {
    let current = true;
    void listMyEvents(null).then((result) => {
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
    const result = await listMyEvents(state.nextCursor);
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

  async function handleCancel(event: PublicEvent) {
    // The confirm step: cancelling is final, there is no undo.
    if (!window.confirm(`Cancel "${event.title}"? This can't be undone. Bookings stay, marked "Event cancelled".`)) {
      return;
    }
    setCancelling((ids) => new Set(ids).add(event.id));
    setCancelErrors((errors) => {
      const next = { ...errors };
      delete next[event.id];
      return next;
    });
    const result = await cancelEvent(event.id);
    setCancelling((ids) => {
      const next = new Set(ids);
      next.delete(event.id);
      return next;
    });
    if (result.ok) {
      // The server's copy (status, version, cancelledAt) replaces ours.
      setState((previous) =>
        previous.kind === "loaded" ? { ...previous, events: replaceEvent(previous.events, result.data) } : previous,
      );
    } else {
      // e.g. 409 EVENT_STARTED: "The event has already started".
      setCancelErrors((errors) => ({ ...errors, [event.id]: result.message }));
    }
  }

  return (
    <div className="my-events-list">
      <h2>Your events</h2>
      {state.kind === "loading" && <p className="loading">Loading…</p>}
      {state.kind === "error" && <p role="alert">Could not load your events: {state.message}</p>}
      {state.kind === "loaded" && (
        <>
          {state.events.length === 0 && (
            <div className="empty-state">
              <p className="empty-state-title">You haven't created any events yet.</p>
              <p className="muted">Use the form to create your first one.</p>
            </div>
          )}
          <ul className="event-list">
            {state.events.map((event) => (
              <li key={event.id} className="event-card">
                <DateBadge startsAt={event.startsAt} />
                <div className="event-card-body">
                  <h3 className="event-card-title">
                    <Link to={`/events/${event.id}`}>{event.title}</Link>{" "}
                    {event.status === "cancelled" && <span className="badge badge-cancelled">Cancelled</span>}
                  </h3>
                  <p className="event-card-meta">{event.location}</p>
                  <p className="event-card-meta">
                    <time dateTime={event.startsAt}>{formatEventTime(event.startsAt)}</time>
                  </p>
                  <div className="seats">
                    <SeatsBar seatsLeft={event.seatsLeft} totalSeats={event.totalSeats} />
                    {event.totalSeats - event.seatsLeft} of {event.totalSeats} seats booked
                  </div>
                  <div className="event-card-actions">
                    {/* Hidden for cancelled events. Started events still show it:
                        the server is the judge (409 EVENT_STARTED), not this
                        browser's clock. */}
                    {event.status === "scheduled" && (
                      <button
                        type="button"
                        className="button-danger"
                        onClick={() => void handleCancel(event)}
                        disabled={cancelling.has(event.id)}
                      >
                        {cancelling.has(event.id) ? "Cancelling…" : "Cancel event"}
                      </button>
                    )}
                    {cancelErrors[event.id] && <p role="alert">Could not cancel: {cancelErrors[event.id]}</p>}
                    <AttendeeList eventId={event.id} />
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
    </div>
  );
}

type AttendeesState =
  | { kind: "hidden" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "loaded"; attendees: Attendee[]; nextCursor: string | null; loadingMore: boolean; moreError?: string };

// Who has booked one of my events, oldest booking first. Loaded only when
// opened (most of the time nobody needs it, and each list is a query), with
// "Load more" for the next page. Hiding and showing again reloads page one,
// so the list is never stale.
function AttendeeList({ eventId }: { eventId: number }) {
  const [state, setState] = useState<AttendeesState>({ kind: "hidden" });

  async function show() {
    setState({ kind: "loading" });
    const result = await listAttendees(eventId, null);
    setState(
      result.ok
        ? { kind: "loaded", attendees: result.data.data, nextCursor: result.data.nextCursor, loadingMore: false }
        : { kind: "error", message: result.message },
    );
  }

  async function loadMore() {
    if (state.kind !== "loaded" || state.nextCursor === null || state.loadingMore) return;
    setState({ ...state, loadingMore: true, moreError: undefined });
    const result = await listAttendees(eventId, state.nextCursor);
    setState((previous) => {
      if (previous.kind !== "loaded") return previous;
      if (!result.ok) return { ...previous, loadingMore: false, moreError: result.message };
      return {
        kind: "loaded",
        attendees: appendAttendees(previous.attendees, result.data.data),
        nextCursor: result.data.nextCursor,
        loadingMore: false,
      };
    });
  }

  if (state.kind === "hidden") {
    return (
      <button type="button" onClick={() => void show()}>
        Show attendees
      </button>
    );
  }
  return (
    <div className="attendees">
      <button type="button" onClick={() => setState({ kind: "hidden" })}>
        Hide attendees
      </button>
      {state.kind === "loading" && <p className="loading">Loading attendees…</p>}
      {state.kind === "error" && <p role="alert">Could not load attendees: {state.message}</p>}
      {state.kind === "loaded" && (
        <>
          {state.attendees.length === 0 && <p className="muted">Nobody has booked yet.</p>}
          <ul>
            {state.attendees.map((attendee) => (
              <li key={attendee.bookingId}>
                {attendee.displayName} · <a href={`mailto:${attendee.email}`}>{attendee.email}</a> ·{" "}
                <span className="muted">
                  booked <time dateTime={attendee.bookedAt}>{formatEventTime(attendee.bookedAt)}</time>
                </span>
              </li>
            ))}
          </ul>
          {state.moreError && <p role="alert">Could not load more: {state.moreError}</p>}
          {state.nextCursor !== null && (
            <button type="button" className="load-more" onClick={() => void loadMore()} disabled={state.loadingMore}>
              {state.loadingMore ? "Loading…" : "Load more attendees"}
            </button>
          )}
        </>
      )}
    </div>
  );
}

function CreateEventForm() {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [location, setLocation] = useState("");
  const [startsAtLocal, setStartsAtLocal] = useState("");
  const [totalSeats, setTotalSeats] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    // The browser's local wall-clock time, turned into a UTC instant here,
    // where we know the timezone. The server does the real validation.
    const startsAt = localInputToIso(startsAtLocal);
    if (!startsAt) {
      setError("Pick a date and time.");
      return;
    }
    setBusy(true);
    const result = await createEvent({ title, description, location, startsAt, totalSeats: Number(totalSeats) });
    setBusy(false);
    if (result.ok) navigate(`/events/${result.data.id}`);
    // e.g. "startsAt: Must be in the future". Validation errors name the field.
    else setError(result.message);
  }

  return (
    <form onSubmit={(event) => void handleSubmit(event)}>
      <h2>Create an event</h2>
      <label>
        Title
        <input required maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} />
      </label>
      <label>
        Description <span className="muted">(optional)</span>
        <textarea maxLength={5000} rows={4} value={description} onChange={(e) => setDescription(e.target.value)} />
      </label>
      <label>
        Location
        <input required maxLength={200} value={location} onChange={(e) => setLocation(e.target.value)} />
      </label>
      <label>
        Starts at <span className="muted">(your local time)</span>
        <input
          type="datetime-local"
          required
          value={startsAtLocal}
          onChange={(e) => setStartsAtLocal(e.target.value)}
        />
      </label>
      <label>
        Seats
        <input
          type="number"
          required
          min={1}
          max={10000}
          step={1}
          value={totalSeats}
          onChange={(e) => setTotalSeats(e.target.value)}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <button type="submit" className="button-primary" disabled={busy}>
        Create event
      </button>
    </form>
  );
}
