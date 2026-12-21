-- People who can log in. There is no role column: authorization is
-- "is this yours?", checked in the code (see PRD, Auth and authorization).
CREATE TABLE users (
  -- integer, not bigint: pg returns int4 as a JS number (bigint comes back as a string).
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- Always stored lowercased, so "Aly@Example.com" and "aly@example.com"
  -- are one account. The app lowercases; the CHECK makes sure it can't forget.
  email text NOT NULL,
  -- bcrypt hash (includes its own salt and cost). Never the password itself.
  password_hash text NOT NULL,
  display_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Named, so the app can recognise this exact violation (23505) as EMAIL_TAKEN.
  CONSTRAINT users_email_key UNIQUE (email),
  CONSTRAINT users_email_lowercase CHECK (email = lower(email)),
  CONSTRAINT users_display_name_length CHECK (char_length(display_name) BETWEEN 1 AND 50)
);
