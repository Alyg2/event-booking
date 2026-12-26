## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

A logged-in user creates an event and anyone can open its page. Creates the `events` table with its constraints and `version` column, `POST /v1/events` and `GET /v1/events/:id`, a minimal create form on `/my-events`, and the event page at `/events/:id`. All public event reads go through one function. See PRD "Schema", "API contract" and "Validation".

## Acceptance criteria

- [x] Migration creates `events` with `CHECK (total_seats BETWEEN 1 AND 10000)` and `CHECK (seats_booked >= 0 AND seats_booked <= total_seats)`, `status` `scheduled` | `cancelled`, `version`, UTC `starts_at`
- [x] `POST /v1/events` returns 201 with a `Location` header; 401 without a token; 400 `VALIDATION_FAILED` for a past `starts_at`, seats outside 1–10000, or title, description or location outside the PRD limits
- [x] `GET /v1/events/:id` returns the event with `seatsLeft`, `status` and `version`; 404 for an unknown id
- [x] `/events/:id` shows title, description, date/time in the viewer's timezone, location and seats left; unknown ids show a not-found page
- [x] `/my-events` has a create form that navigates to the new event's page on success

## Blocked by

- Blocked by `issues/005-sign-up-and-log-in.md`

## User stories addressed

- User story 5
- User story 11
- User story 34
- User story 35

## Notes

- Done: migration `0003_create_events.sql` (all PRD columns, named CHECKs
  including `events_seats_booked_within_total` for issue 011, a
  status/cancelled_at consistency CHECK, length CHECKs, FK to users), the
  events service (`create`, `getOne`, one public read path), `POST /v1/events`,
  `GET /v1/events/:id`, the `/events/:id` page and the create form on
  `/my-events`.
- `version` is `integer`, not the PRD's `bigint` (pg returns bigint as a string).
- The two list indexes from the PRD (`(starts_at, id)` and
  `(organizer_id, starts_at DESC, id)`) are created now, in the same
  migration, so issues 009 and 010 don't need a migration for them.
- A malformed id (`/v1/events/abc`, `0`, `99999999999`) is 400
  `VALIDATION_FAILED` (a failed param schema, like every other schema); the
  web page shows "Event not found" for both 400 and 404.
- The response includes `organizer: { id, displayName }` (never the email).
- Rate limit on event creation is issue 017, not done here.
- UI checked by build and typecheck only (logic is unit tested); not clicked
  through in a browser.
