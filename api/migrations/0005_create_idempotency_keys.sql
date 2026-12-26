-- One row per (user, Idempotency-Key) for POST /v1/events/:id/bookings.
-- The booking transaction inserts the row FIRST, then books, then stores
-- the 201 response on it, then commits: the row and the booking exist
-- together or not at all. A failed attempt rolls the row back too, so only
-- successful responses are ever stored.
CREATE TABLE idempotency_keys (
  -- Keys are per user: the primary key is the pair, so two users who pick
  -- the same key never see each other's rows. No ON DELETE CASCADE, as
  -- elsewhere: v1 never deletes users.
  user_id integer NOT NULL REFERENCES users (id),
  key text NOT NULL,
  -- SHA-256 (hex) of the request: method, path (event id) and body. A
  -- repeat with a different hash is 422 IDEMPOTENCY_KEY_REUSED.
  request_hash text NOT NULL,
  -- NULL only while the first attempt's transaction is still open (nobody
  -- else can see the row then); every committed row has both.
  response_status integer,
  response_body jsonb,
  -- Keys are honoured for 24 hours from here; older ones count as new.
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key),
  -- The API refuses longer keys with a 400 before they get here; this is
  -- the last line of defence (same limit, 255).
  CONSTRAINT idempotency_keys_key_length CHECK (char_length(key) BETWEEN 1 AND 255)
);
