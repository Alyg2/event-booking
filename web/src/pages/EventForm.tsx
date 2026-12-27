import { useState, type ChangeEvent, type FormEvent } from "react";
import type { ApiResult } from "../api";
import { localInputToIso, type EventFormValues } from "../events";

type Props = {
  heading: string;
  submitLabel: string;
  initial: EventFormValues;
  // Send it. On success the caller moves to another page; on failure the
  // form stays as it is and shows the message.
  onSubmit: (values: EventFormValues) => Promise<ApiResult<unknown>>;
};

// The one form for an event's details, used to create and to edit.
export function EventForm({ heading, submitLabel, initial, onSubmit }: Props) {
  const [values, setValues] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // set("title") is the change handler of the title input.
  function set(field: keyof EventFormValues) {
    return (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setValues((previous) => ({ ...previous, [field]: e.target.value }));
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    // The server does the real validation; it just can't be sent a time that
    // doesn't exist.
    if (!localInputToIso(values.startsAt)) {
      setError("Pick a date and time.");
      return;
    }
    setBusy(true);
    const result = await onSubmit(values);
    setBusy(false);
    if (!result.ok) setError(result.message);
  }

  return (
    <form onSubmit={(event) => void handleSubmit(event)}>
      <h2>{heading}</h2>
      <label>
        Title
        <input required maxLength={120} value={values.title} onChange={set("title")} />
      </label>
      <label>
        Description <span className="muted">(optional)</span>
        <textarea maxLength={5000} rows={4} value={values.description} onChange={set("description")} />
      </label>
      <label>
        Location
        <input required maxLength={200} value={values.location} onChange={set("location")} />
      </label>
      <label>
        Starts at <span className="muted">(your local time)</span>
        <input
          type="datetime-local"
          required
          value={values.startsAt}
          onChange={set("startsAt")}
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
          value={values.totalSeats}
          onChange={set("totalSeats")}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <button type="submit" className="button-primary" disabled={busy}>
        {submitLabel}
      </button>
    </form>
  );
}
