-- When the user confirmed their email address by opening the link we sent
-- (issue 026). NULL = not confirmed yet: they can't create events.
--
-- Nullable and without a default, so the code that is running while this
-- migration runs keeps working. Someone it signs up is simply unverified, and
-- can ask for the link once the new version is live.
ALTER TABLE users ADD COLUMN email_verified_at timestamptz;

-- Whoever already has an account joined under the old rules.
UPDATE users SET email_verified_at = now();
