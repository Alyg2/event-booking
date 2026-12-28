import { z } from "zod";
import { AppError } from "./errors.js";

// Cursor (keyset) pagination, shared by every list endpoint: the public event
// list now; My events, My bookings and attendee lists later.
//
// A page is { data, nextCursor }. nextCursor is an opaque string the client
// sends back as ?cursor= to get the next page; null means "no more pages".
// Inside, it is base64url of JSON: { scope, key }.
//   - key: the sort key of the last item on the page, e.g.
//     { startsAt: "2030-01-01T19:00:00.123456Z", id: 42 }. The next page is
//     "rows that sort after this key", a WHERE the database answers with an
//     index, however deep you page.
//   - scope: which list and filter made the cursor. The PRD says a cursor
//     is only valid for the list and filter that produced it, so a cursor
//     from "events from 1 March" pasted into "upcoming events" is refused.
// "Opaque" means clients must not read or build cursors, so we can change
// what's inside later without breaking them. It is not a secret: anyone can
// decode base64. That's fine, it only holds public sort values.

export const DEFAULT_PAGE_SIZE = 20;
// The cap protects the database and the response size: nobody can ask for
// a million rows in one request.
export const MAX_PAGE_SIZE = 50;

// ?limit=. Query values are strings: digits only, no leading zero, 1 to 50.
// More than 50 is a 400, not silently clamped, so the client learns the rule.
export const limitSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,2}$/, `Must be a whole number from 1 to ${MAX_PAGE_SIZE}`)
  .transform(Number)
  .refine((limit) => limit <= MAX_PAGE_SIZE, `Must be at most ${MAX_PAGE_SIZE}`)
  .default(DEFAULT_PAGE_SIZE);

// Refusing longer ones early means we never decode or parse a huge string.
// Real cursors fit: the longest holds a 100-character search (its scope),
// which is up to 300 bytes, more once escaped as JSON and written in base64.
const MAX_CURSOR_LENGTH = 2048;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

const invalidCursor = () => new AppError(400, "INVALID_CURSOR", "The cursor is invalid or belongs to another list");

export function encodeCursor(scope: string, key: unknown): string {
  return Buffer.from(JSON.stringify({ scope, key })).toString("base64url");
}

// Turn ?cursor= back into a sort key, checked by the caller's schema.
// Anything wrong (not base64url, not JSON, wrong shape, other scope) is
// 400 INVALID_CURSOR. The message never echoes the cursor.
export function decodeCursor<KeySchema extends z.ZodType>(
  cursor: string,
  scope: string,
  keySchema: KeySchema,
): z.infer<KeySchema> {
  if (cursor.length === 0 || cursor.length > MAX_CURSOR_LENGTH || !BASE64URL.test(cursor)) throw invalidCursor();

  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw invalidCursor();
  }

  const envelope = z.object({ scope: z.literal(scope), key: z.unknown() }).safeParse(json);
  if (!envelope.success) throw invalidCursor();
  const key = keySchema.safeParse(envelope.data.key);
  if (!key.success) throw invalidCursor();
  return key.data;
}

export type Page<Item> = { data: Item[]; nextCursor: string | null };

// The "limit + 1" trick: the caller fetched up to limit + 1 rows. If the
// extra row came back, there is at least one more page, so we drop it and
// make a cursor from the last row we keep. If not, this is the last page.
// That answers "is there more?" without a second query or a COUNT(*).
export function buildPage<Row, Item>({
  rows,
  limit,
  scope,
  toItem,
  keyOf,
}: {
  rows: Row[];
  limit: number;
  scope: string;
  toItem: (row: Row) => Item;
  keyOf: (row: Row) => unknown;
}): Page<Item> {
  const pageRows = rows.slice(0, limit);
  const last = pageRows[pageRows.length - 1];
  const hasMore = rows.length > limit;
  return {
    data: pageRows.map(toItem),
    nextCursor: hasMore && last !== undefined ? encodeCursor(scope, keyOf(last)) : null,
  };
}
