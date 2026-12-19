## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

A logged-in user creates an event and anyone can open its page. Creates the `events` table with its constraints and `version` column, `POST /v1/events` and `GET /v1/events/:id`, a minimal create form on `/my-events`, and the event page at `/events/:id`. All public event reads go through one function. See PRD "Schema", "API contract" and "Validation".

## Acceptance criteria

- [ ] Migration creates `events` with `CHECK (total_seats BETWEEN 1 AND 10000)` and `CHECK (seats_booked >= 0 AND seats_booked <= total_seats)`, `status` `scheduled` | `cancelled`, `version`, UTC `starts_at`
- [ ] `POST /v1/events` returns 201 with a `Location` header; 401 without a token; 400 `VALIDATION_FAILED` for a past `starts_at`, seats outside 1–10000, or title, description or location outside the PRD limits
- [ ] `GET /v1/events/:id` returns the event with `seatsLeft`, `status` and `version`; 404 for an unknown id
- [ ] `/events/:id` shows title, description, date/time in the viewer's timezone, location and seats left; unknown ids show a not-found page
- [ ] `/my-events` has a create form that navigates to the new event's page on success

## Blocked by

- Blocked by `issues/005-sign-up-and-log-in.md`

## User stories addressed

- User story 5
- User story 11
- User story 34
- User story 35
