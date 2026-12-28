-- Single-use tokens sent by email: "choose a new password" (issue 025) and
-- "confirm your address" (issue 026).
CREATE TABLE email_tokens (
  -- Deleting a user deletes their tokens.
  user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  purpose text NOT NULL,
  -- SHA-256 (hex) of the token. The token itself is only in the email, so a
  -- leaked copy of this table can't be used to take over an account.
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  -- Set when the token is used: it works once.
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- One row per user and purpose. A new token overwrites the old one, so an
  -- older email's link can't work any more, even if two are asked for at once.
  CONSTRAINT email_tokens_pkey PRIMARY KEY (user_id, purpose),
  CONSTRAINT email_tokens_token_hash_key UNIQUE (token_hash),
  CONSTRAINT email_tokens_purpose_check CHECK (purpose IN ('password_reset', 'email_verification'))
);

-- A password reset ends every session of the user, with its own reason.
-- A CHECK can't be edited, only replaced. The new list contains the old one,
-- so the code that is running while this migration runs keeps working.
ALTER TABLE refresh_tokens
  DROP CONSTRAINT refresh_tokens_revoked_reason_check,
  ADD CONSTRAINT refresh_tokens_revoked_reason_check
    CHECK (revoked_reason IN ('rotated', 'logout', 'reuse_detected', 'password_reset'));
