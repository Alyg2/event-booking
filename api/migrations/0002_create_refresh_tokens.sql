-- Refresh tokens: long-lived, opaque, and revocable (unlike access tokens).
-- One row per token ever issued. Each refresh revokes the old row and adds a
-- new one in the same family (see PRD, Auth and authorization).
CREATE TABLE refresh_tokens (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- Deleting a user deletes their tokens (the nightly reset truncates anyway).
  user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  -- Every token descended from one login shares a family. Reuse of a stolen
  -- token revokes the whole family. A login inserts without one and gets a
  -- fresh family (gen_random_uuid() is built into Postgres 13+); a rotation
  -- copies the old token's family_id.
  family_id uuid NOT NULL DEFAULT gen_random_uuid(),
  -- SHA-256 (hex) of the token. The token itself is never stored, so a leaked
  -- copy of this table can't be used to log in.
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT refresh_tokens_token_hash_key UNIQUE (token_hash),
  CONSTRAINT refresh_tokens_revoked_reason_check
    CHECK (revoked_reason IN ('rotated', 'logout', 'reuse_detected')),
  -- Revoked means both columns are set; live means neither is.
  CONSTRAINT refresh_tokens_revoked_consistent
    CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL))
);

-- Reuse detection revokes "every token in this family".
CREATE INDEX refresh_tokens_family_id_idx ON refresh_tokens (family_id);
