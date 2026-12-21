import { useState, type FormEvent } from "react";
import type { User } from "../auth";
import { createEvent, localInputToIso } from "../events";
import { Link } from "../Link";
import { navigate } from "../router";

type Props = { user: User | null; sessionChecked: boolean };

// /my-events: for now, the create form. The list of your events, cancel
// button and attendee list come in later issues.
export function MyEventsPage({ user, sessionChecked }: Props) {
  if (!sessionChecked) return <p className="muted">Loading…</p>;
  if (!user) {
    return (
      <section>
        <h2>My events</h2>
        <p>
          <Link to="/login">Log in</Link> to create and manage events.
        </p>
      </section>
    );
  }
  return (
    <section>
      <h2>My events</h2>
      <CreateEventForm />
    </section>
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
      <h3>Create an event</h3>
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
      <button type="submit" disabled={busy}>
        Create event
      </button>
    </form>
  );
}
