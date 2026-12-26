-- Events that people can book. The API validates every field first (zod);
-- these constraints are the last line of defence, so no bug, script or
-- hand-written query can store an event that breaks the rules.
CREATE TABLE events (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- No ON DELETE CASCADE: deleting a user must never make their events (and
  -- everyone's bookings for them) silently disappear. v1 never deletes users;
  -- the nightly reset truncates everything at once.
  organizer_id integer NOT NULL REFERENCES users (id),
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  location text NOT NULL,
  -- timestamptz stores an instant (internally UTC). "20:00+01:00" and
  -- "19:00Z" are the same value. Each viewer's browser picks the timezone.
  starts_at timestamptz NOT NULL,
  total_seats integer NOT NULL,
  -- Denormalized counter: how many active bookings this event has. Changed
  -- only inside the booking and cancel-booking transactions, so reading
  -- "seats left" is one row, not a COUNT(*) over bookings.
  seats_booked integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'scheduled',
  -- Bumped by every change to this row, in the same UPDATE. Live updates
  -- carry it, so a browser can ignore a message older than what it has.
  -- integer, not the PRD's bigint: pg returns int4 as a JS number (bigint
  -- comes back as a string), and 2 billion changes to one event is plenty.
  version integer NOT NULL DEFAULT 1,
  -- Set when an edit changes starts_at or location (issue 011).
  details_changed_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Named, so the app can recognise exactly which rule fired (code 23514).
  CONSTRAINT events_total_seats_range CHECK (total_seats BETWEEN 1 AND 10000),
  -- Makes overbooking impossible at the lowest level, and makes "lower
  -- total_seats below seats_booked" fail (issue 011: SEATS_BELOW_BOOKED).
  CONSTRAINT events_seats_booked_within_total CHECK (seats_booked >= 0 AND seats_booked <= total_seats),
  CONSTRAINT events_status_check CHECK (status IN ('scheduled', 'cancelled')),
  -- Cancelled means cancelled_at is set; scheduled means it isn't.
  CONSTRAINT events_cancelled_consistent CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL)),
  CONSTRAINT events_title_length CHECK (char_length(title) BETWEEN 1 AND 120),
  CONSTRAINT events_description_length CHECK (char_length(description) <= 5000),
  CONSTRAINT events_location_length CHECK (char_length(location) BETWEEN 1 AND 200)
);

-- One index per list order (PRD "Schema"), added now with the table.
-- Public list: ORDER BY starts_at, id (issue 009).
CREATE INDEX events_starts_at_id_idx ON events (starts_at, id);
-- My events: WHERE organizer_id = $1 ORDER BY starts_at DESC, id (issue 010).
-- It also serves the foreign key (finding a user's events).
CREATE INDEX events_organizer_starts_at_id_idx ON events (organizer_id, starts_at DESC, id);
