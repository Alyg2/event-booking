import { useEffect, useRef, useState } from "react";
import type { User } from "../auth";
import { bookingAction, bookingClosedReason, cancelBooking, createBooker, getMyBooking, type Booking } from "../bookings";
import { formatEventTime, type PublicEvent } from "../events";
import { watchEvent } from "../live";
import { Link } from "../Link";
import { titled } from "../router";
import { DateBadge, SeatsBar } from "./HomePage";
import { NotFoundPage } from "./NotFoundPage";

type State =
  | { kind: "loading" }
  | { kind: "loaded"; event: PublicEvent }
  | { kind: "notFound" }
  | { kind: "error"; message: string };

// The Book / Cancel button's state: a request in flight, its happy
// outcome to announce, or its error to show.
type BookingState =
  | { kind: "idle" }
  | { kind: "booking" }
  | { kind: "cancelling" }
  | { kind: "done"; message: string }
  | { kind: "failed"; message: string };

// /events/:id: one event, readable by anyone. Logged-in users can book it,
// and cancel their booking. The seat count and status update live (SSE,
// see live.ts) as other people book and cancel, or the organizer cancels.
export function EventPage({ id, user }: { id: string; user: User | null }) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [bookingState, setBookingState] = useState<BookingState>({ kind: "idle" });
  // The logged-in user's active booking for this event, asked from the
  // server (GET /v1/events/:id/bookings/mine) so it survives a reload.
  const [myBooking, setMyBooking] = useState<Booking | null>(null);
  const userId = user?.id ?? null;
  // One booker per page: it remembers the Idempotency-Key of an attempt
  // whose outcome is unknown, so clicking again after a network error resends the same key.
  const [bookSeat] = useState(() => createBooker());
  // The live watcher of the event shown, so refresh() below can use it.
  const watcher = useRef<ReturnType<typeof watchEvent> | null>(null);

  useEffect(() => {
    // Ignore a late answer for an id we've already navigated away from.
    let current = true;
    let first = true;
    setState({ kind: "loading" });
    setBookingState({ kind: "idle" });
    setMyBooking(null);
    // Opens the stream, fetches the event, and calls onEvent with the
    // newest copy every time it changes (never an older version).
    const watching = watchEvent(id, {
      onEvent(event) {
        if (!current) return;
        setState({ kind: "loaded", event });
        // Our own booking: asked once, when the event first loads. Live
        // messages only say how many seats are left, not whose they are.
        if (!first) return;
        first = false;
        if (userId === null) return;
        void getMyBooking(event.id).then((mine) => {
          if (current && mine.ok) setMyBooking(mine.data);
        });
      },
      onFetchFailed(result) {
        if (!current) return;
        // 400: the id can't be an event id ("/events/abc"); for a visitor
        // that's the same as an event that doesn't exist.
        if (result.status === 404 || result.status === 400) setState({ kind: "notFound" });
        else setState({ kind: "error", message: result.message });
      },
    });
    watcher.current = watching;
    return () => {
      current = false;
      // Leaving the page (or switching event) closes the stream; without
      // this the browser would keep the connection open in the background.
      watching.stop();
      watcher.current = null;
    };
  }, [id, userId]);

  // The event's own name in the browser tab, once we know it.
  const title = state.kind === "loaded" ? state.event.title : null;
  useEffect(() => {
    if (title !== null) document.title = titled(title);
  }, [title]);

  if (state.kind === "loading") return <p className="loading">Loading…</p>;
  if (state.kind === "notFound") return <NotFoundPage title="Event not found" />;
  if (state.kind === "error") return <p role="alert">Could not load the event: {state.message}</p>;

  const { event } = state;

  // After a book or cancel, success or not, the seat count has probably
  // changed (ours, or someone else's): show the server's current copy, and
  // what it says about our booking (e.g. a failed cancel because we had
  // already cancelled in another tab).
  // The event goes through the watcher, so this fetch can't overwrite a
  // newer live update that arrived meanwhile.
  async function refresh() {
    const [, mine] = await Promise.all([watcher.current?.refresh(), getMyBooking(event.id)]);
    if (mine.ok) setMyBooking(mine.data);
  }

  async function handleBook() {
    setBookingState({ kind: "booking" });
    const result = await bookSeat(event.id);
    if (result.ok) setMyBooking(result.data);
    setBookingState(
      result.ok
        ? { kind: "done", message: "You're booked. See you there!" }
        : { kind: "failed", message: `Could not book: ${result.message}` },
    );
    await refresh();
  }

  async function handleCancel(booking: Booking) {
    // A seat given up may go to someone else right away: ask first.
    if (!window.confirm("Cancel your booking? Your seat may go to someone else.")) return;
    setBookingState({ kind: "cancelling" });
    const result = await cancelBooking(booking.id);
    if (result.ok) setMyBooking(null);
    setBookingState(
      result.ok
        ? { kind: "done", message: "Your booking is cancelled." }
        : { kind: "failed", message: `Could not cancel: ${result.message}` },
    );
    await refresh();
  }

  const action = bookingAction(event, myBooking, user !== null);
  const closedReason = action === "cancel" ? null : bookingClosedReason(event);
  const busy = bookingState.kind === "booking" || bookingState.kind === "cancelling";

  return (
    <article>
      <div className="event-header">
        <DateBadge startsAt={event.startsAt} />
        <h1>
          {event.title} {event.status === "cancelled" && <span className="badge badge-cancelled">Cancelled</span>}
        </h1>
      </div>
      <div className="event-layout">
        <div className="event-details">
          <dl>
            <dt>When</dt>
            {/* startsAt is UTC; this shows it in the viewer's own timezone. */}
            <dd>
              <time dateTime={event.startsAt}>{formatEventTime(event.startsAt)}</time>
            </dd>
            <dt>Where</dt>
            <dd>{event.location}</dd>
            <dt>Seats left</dt>
            <dd>
              {event.seatsLeft} of {event.totalSeats}
              <SeatsBar seatsLeft={event.seatsLeft} totalSeats={event.totalSeats} />
            </dd>
            <dt>Organizer</dt>
            <dd>{event.organizer.displayName}</dd>
          </dl>
          {/* Plain text: React escapes it, so a description can't inject HTML. */}
          {event.description && <p className="event-description">{event.description}</p>}
        </div>

        <section className="booking">
          {closedReason && <p className="booking-closed">{closedReason}</p>}
          {/* Not once the event is cancelled: "See you there!" would be wrong. */}
          {bookingState.kind === "done" && event.status !== "cancelled" && (
            <p role="status">{bookingState.message}</p>
          )}
          {action === "cancel" && myBooking && (
            <>
              <p className="muted">You have a seat for this event.</p>
              <button
                type="button"
                className="button-danger"
                onClick={() => void handleCancel(myBooking)}
                disabled={busy}
              >
                {bookingState.kind === "cancelling" ? "Cancelling…" : "Cancel booking"}
              </button>
            </>
          )}
          {action === "book" && (
            <>
              {/* Consent before booking: the attendee list shows these. */}
              <p className="muted">The organizer will see your name and email.</p>
              <button type="button" className="button-primary" onClick={() => void handleBook()} disabled={busy}>
                {bookingState.kind === "booking" ? "Booking…" : "Book a seat"}
              </button>
            </>
          )}
          {action === "login" && (
            <p className="muted">
              <Link to="/login">Log in</Link> to book a seat.
            </p>
          )}
          {bookingState.kind === "failed" && <p role="alert">{bookingState.message}</p>}
        </section>
      </div>
    </article>
  );
}
