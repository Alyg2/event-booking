import { useEffect, useState } from "react";
import { appendAttendees, listAttendees, type Attendee } from "../attendees";
import type { User } from "../auth";
import {
  appendPage,
  cancelEvent,
  createEvent,
  EMPTY_EVENT_FORM,
  formatEventTime,
  listMyEvents,
  localInputToIso,
  replaceEvent,
  type EventFormValues,
  type PublicEvent,
} from "../events";
import { Link } from "../Link";
import { navigate } from "../router";
import { EventForm } from "./EventForm";
import { DateBadge, SeatsBar } from "./HomePage";

type Props = { user: User | null; sessionChecked: boolean };

// /my-events: the create form, then your events (newest date first, with
// cancelled and past ones), Edit and Cancel buttons and a "Show
// attendees" toggle on each.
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
        {user.emailVerified ? <CreateEventForm /> : <ConfirmEmailFirst email={user.email} />}
        <MyEventsList canCreate={user.emailVerified} />
      </div>
    </section>
  );
}

type ListState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "loaded"; events: PublicEvent[]; nextCursor: string | null; loadingMore: boolean; moreError?: string };

function MyEventsList({ canCreate }: { canCreate: boolean }) {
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
    const question = `Cancel "${event.title}"? This can't be undone. People who booked get an email, and their bookings stay, marked "Event cancelled".`;
    if (!window.confirm(question)) return;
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
              {canCreate && <p className="muted">Use the form to create your first one.</p>}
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
                    {event.status === "scheduled" && (
                      <Link to={`/events/${event.id}/edit`} className="button-secondary">
                        Edit
                      </Link>
                    )}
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
                {attendee.displayName} ·{" "}
                {attendee.email && (
                  <>
                    <a href={`mailto:${attendee.email}`}>{attendee.email}</a> ·{" "}
                  </>
                )}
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

// Instead of the form: the server would refuse it (403 EMAIL_NOT_VERIFIED), so
// say so before anyone fills it in. The banner above has the Resend button.
function ConfirmEmailFirst({ email }: { email: string }) {
  return (
    <section className="empty-state">
      <h2>Confirm your email address first</h2>
      <p>Everyone can see your events, so we make sure that organizers can be reached.</p>
      <p className="muted">Open the link we emailed to {email}, then create your event here. You can book seats meanwhile.</p>
    </section>
  );
}

function CreateEventForm() {
  async function create(values: EventFormValues) {
    const { title, description, location } = values;
    // The browser's local wall-clock time, turned into a UTC instant here,
    // where we know the timezone. (The form has checked that it is one.)
    const startsAt = localInputToIso(values.startsAt) ?? "";
    const result = await createEvent({ title, description, location, startsAt, totalSeats: Number(values.totalSeats) });
    if (result.ok) navigate(`/events/${result.data.id}`);
    return result;
  }

  return (
    <EventForm heading="Create an event" submitLabel="Create event" initial={EMPTY_EVENT_FORM} onSubmit={create} />
  );
}
