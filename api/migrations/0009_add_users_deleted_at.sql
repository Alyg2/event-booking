-- When the user deleted their account (issue 029). NULL = a normal account.
--
-- The row stays, because events and bookings point at it, but nothing personal
-- stays in it: email, name and password hash are overwritten in the same
-- UPDATE that sets this (src/auth/account.ts).
--
-- Nullable and without a default, so the code that is running while this
-- migration runs keeps working.
ALTER TABLE users ADD COLUMN deleted_at timestamptz;

-- Changing your password ends your other sessions, with its own reason. The
-- new list contains the old one (as in 0006).
ALTER TABLE refresh_tokens
  DROP CONSTRAINT refresh_tokens_revoked_reason_check,
  ADD CONSTRAINT refresh_tokens_revoked_reason_check
    CHECK (revoked_reason IN ('rotated', 'logout', 'reuse_detected', 'password_reset', 'password_changed'));
