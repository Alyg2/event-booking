-- Emails that still have to be sent: "tell this person about this event"
-- (issue 028). A row is written in the same transaction as the change it is
-- about, so a change without its emails, or emails without the change, can't
-- happen. A worker sends them (src/email/outbox.ts) and deletes what it sent.
--
-- No address and no text: the email is written when it is sent, from the
-- event as it is then.
CREATE TABLE email_outbox (
  -- A uuid, not a counter: a counter starts again at 1 after the nightly
  -- reset, and the worker could then delete a new row with an old row's id.
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- CASCADE, because the seed deletes the demo events and makes them again.
  event_id integer NOT NULL REFERENCES events (id) ON DELETE CASCADE,
  user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind text NOT NULL,
  -- How many times a worker has started sending it.
  attempts integer NOT NULL DEFAULT 0,
  -- Not before this time. A worker that takes a row moves this a minute ahead
  -- (a lease): others leave the row alone, and if the worker dies, the row is
  -- simply due again.
  due_at timestamptz NOT NULL,
  -- Set when we gave up. The row stays, so it can be looked into.
  failed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT email_outbox_kind_check CHECK (kind IN ('event_changed', 'event_cancelled'))
);

-- At most one waiting email per person and event. Also finds an event's
-- waiting rows, when a newer change replaces them.
CREATE UNIQUE INDEX email_outbox_one_waiting ON email_outbox (event_id, user_id) WHERE failed_at IS NULL;

-- The worker's question: which waiting row is due first?
CREATE INDEX email_outbox_due_at_idx ON email_outbox (due_at) WHERE failed_at IS NULL;
