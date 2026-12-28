import { useEffect, useState } from "react";
import type { User } from "../auth";
import {
  editedFields,
  editEvent,
  eventFormValues,
  getEvent,
  type EventFormValues,
  type PublicEvent,
} from "../events";
import { Link } from "../Link";
import { navigate } from "../router";
import { EventForm } from "./EventForm";
import { NotFoundPage } from "./NotFoundPage";

type State =
  | { kind: "loading" }
  | { kind: "loaded"; event: PublicEvent }
  | { kind: "notFound" }
  | { kind: "error"; message: string };

type Props = { id: string; user: User | null; sessionChecked: boolean };

// /events/:id/edit: the create form, pre-filled, for the event's organizer.
export function EditEventPage({ id, user, sessionChecked }: Props) {
  const [state, setState] = useState<State>({ kind: "loading" });

  useEffect(() => {
    let current = true;
    setState({ kind: "loading" });
    void getEvent(id).then((result) => {
      if (!current) return;
      if (result.ok) setState({ kind: "loaded", event: result.data });
      else if (result.status === 404 || result.status === 400) setState({ kind: "notFound" });
      else setState({ kind: "error", message: result.message });
    });
    return () => {
      current = false;
    };
  }, [id]);

  if (!sessionChecked || state.kind === "loading") return <p className="loading">Loading…</p>;
  if (state.kind === "notFound") return <NotFoundPage title="Event not found" />;
  if (state.kind === "error") return <p role="alert">Could not load the event: {state.message}</p>;
  const { event } = state;
  if (!user) {
    return (
      <p className="empty-state">
        <span>
          <Link to="/login">Log in</Link> to edit this event.
        </span>
      </p>
    );
  }
  // Only to be helpful: the API is what stops you (403 FORBIDDEN, 409
  // EVENT_CANCELLED).
  if (event.organizer.id !== user.id || event.status === "cancelled") {
    return (
      <section className="empty-state">
        <h1>You can't edit this event</h1>
        <p>{event.status === "cancelled" ? "It has been cancelled." : "Only its organizer can."}</p>
        <p>
          <Link to={`/events/${event.id}`}>Back to the event</Link>
        </p>
      </section>
    );
  }

  const initial = eventFormValues(event);

  async function save(values: EventFormValues) {
    const changes = editedFields(initial, values);
    // Nothing changed: nothing to send (the API refuses an empty edit).
    const result = Object.keys(changes).length === 0 ? NOTHING_TO_SAVE : await editEvent(event.id, changes);
    if (result.ok) navigate(`/events/${event.id}`);
    return result;
  }

  return (
    <section className="edit-event">
      <div className="page-heading">
        <h1>Edit event</h1>
        <p className="muted">
          If you change the time or place, people who booked get an email and see "Updated" on their booking.{" "}
          <Link to="/my-events">Back to my events</Link>
        </p>
      </div>
      <EventForm heading="Event details" submitLabel="Save changes" initial={initial} onSubmit={save} />
    </section>
  );
}

const NOTHING_TO_SAVE = { ok: true, status: 200, data: undefined } as const;
