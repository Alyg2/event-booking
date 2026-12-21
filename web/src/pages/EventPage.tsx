import { useEffect, useState } from "react";
import { formatEventTime, getEvent, type PublicEvent } from "../events";
import { NotFoundPage } from "./NotFoundPage";

type State =
  | { kind: "loading" }
  | { kind: "loaded"; event: PublicEvent }
  | { kind: "notFound" }
  | { kind: "error"; message: string };

// /events/:id: one event, readable by anyone.
export function EventPage({ id }: { id: string }) {
  const [state, setState] = useState<State>({ kind: "loading" });

  useEffect(() => {
    // Ignore a late answer for an id we've already navigated away from.
    let current = true;
    setState({ kind: "loading" });
    void getEvent(id).then((result) => {
      if (!current) return;
      if (result.ok) setState({ kind: "loaded", event: result.data });
      // 400: the id can't be an event id ("/events/abc"); for a visitor
      // that's the same as an event that doesn't exist.
      else if (result.status === 404 || result.status === 400) setState({ kind: "notFound" });
      else setState({ kind: "error", message: result.message });
    });
    return () => {
      current = false;
    };
  }, [id]);

  if (state.kind === "loading") return <p className="muted">Loading…</p>;
  if (state.kind === "notFound") return <NotFoundPage title="Event not found" />;
  if (state.kind === "error") return <p role="alert">Could not load the event: {state.message}</p>;

  const { event } = state;
  return (
    <article className="event">
      <h2>
        {event.title} {event.status === "cancelled" && <span className="badge badge-cancelled">Cancelled</span>}
      </h2>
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
        </dd>
        <dt>Organizer</dt>
        <dd>{event.organizer.displayName}</dd>
      </dl>
      {/* Plain text: React escapes it, so a description can't inject HTML. */}
      {event.description && <p className="event-description">{event.description}</p>}
    </article>
  );
}
