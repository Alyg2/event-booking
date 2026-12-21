-- One row per booking: who booked which event. Cancelling a booking (issue
-- 014) changes its status, it never deletes the row, so the history stays
-- and the same person can book again later (a new row).
CREATE TABLE bookings (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- No ON DELETE CASCADE, as for events: v1 never deletes events or users.
  event_id integer NOT NULL REFERENCES events (id),
  user_id integer NOT NULL REFERENCES users (id),
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz,
  CONSTRAINT bookings_status_check CHECK (status IN ('active', 'cancelled')),
  -- Cancelled means cancelled_at is set; active means it isn't.
  CONSTRAINT bookings_cancelled_consistent CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL))
);

-- One ACTIVE booking per person per event. A partial index only holds the
-- rows matching its WHERE, so cancelled bookings don't count: cancel, then
-- book again, and the new row is the only active one. Named, because the
-- booking service maps a 23505 on exactly this name to 409 ALREADY_BOOKED.
-- It also serves "does this user hold a booking for this event?".
CREATE UNIQUE INDEX bookings_one_active ON bookings (event_id, user_id) WHERE status = 'active';

-- Attendee list (issue 016): WHERE event_id = $1 ORDER BY created_at, id.
-- Also serves the event_id foreign key.
CREATE INDEX bookings_event_created_at_id_idx ON bookings (event_id, created_at, id);

-- My bookings (issue 015): WHERE user_id = $1, joined to events and ordered
-- by the event's starts_at. That sort column lives in events, so no index
-- on bookings can hold the order; this one finds a user's bookings fast,
-- and the join + sort runs over one person's handful of rows. Also serves
-- the user_id foreign key.
CREATE INDEX bookings_user_id_idx ON bookings (user_id);
