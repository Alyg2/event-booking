## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

Search on the home page by text and by date.

- `GET /v1/events?q=` : case-insensitive "contains" on title, description and location. Combines with `from`, `to`, `limit`, `cursor`.
- The home page gets a search form: text, from date, to date, Search, Clear.

## Decisions

- `q`: trimmed, 1 to 100 characters, no NUL; empty means no filter. Every word must match somewhere (`postgres library` finds a Postgres talk at the library). Cap the number of words. `%`, `_` and `\` are escaped: they're text, not wildcards. Always parameterised.
- `ILIKE '%…%'` can't use a normal index, so it reads the upcoming events. Fine for hundreds or a few thousand; the design doc names the next step (`pg_trgm` GIN index, then full-text search) and why it isn't built yet.
- Searches with `q` skip the Redis cache: each spelling would be its own key, so almost no hits, and anyone could fill Redis. Date filters stay cached as now. `q` is part of the cursor's scope.
- The filters live in the URL (`/?q=jazz&from=2027-01-10&to=2027-01-12`), so results can be shared, and reload and Back work.
- Days are the viewer's own: from = local midnight at the start of that day, to = the end of that day (the API's `to` is exclusive, so the next local midnight; mind daylight saving). A "to" without "from" starts now, and "from" today or earlier also starts now, so the home page never shows past events.
- Answers arriving out of order must not overwrite newer ones.
- "No events match" is a different message from "no upcoming events", with a Clear link.

## Acceptance criteria

- [x] API tests: each field, case, several words, wildcards as text, combined with dates and cancelled events, paging with `q`, cursor from another search refused, limits, cache not used with `q`
- [x] Web unit tests: URL ↔ filters, day boundaries including a daylight-saving day, from after to
- [x] Playwright: search by text, by date, reload keeps it, Back undoes it, no match then Clear
- [x] Looks right at desktop and phone width; labels for screen readers
- [x] README, PRD and design doc updated ("date filter is API only" is no longer true)

## Blocked by

None.

## User stories addressed

- User story 3, now with a screen
- New: "As a visitor, I want to search events by text, so that I can find something I'm interested in."

## Notes

- API tests are in `api/src/events/search.test.ts`; the caps are 100
  characters and 10 words.
- The search text is in the cursor, so the longest cursor the API accepts went
  from 512 to 2048 characters (`api/src/pagination.ts`). Without a search the
  cursor scope is unchanged, so cursors from before the deploy keep working.
- `web/src/search.ts` turns the URL into filters and the filters into the API's
  query. `navigate()` and `useAddress()` (was `usePath()`) now include the
  query string.
- "Clear" is a button, not a link: it also moves the focus and empties the
  form.
