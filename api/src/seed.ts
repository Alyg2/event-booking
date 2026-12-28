import { randomBytes } from "node:crypto";
import bcrypt from "bcrypt";
import type pg from "pg";
import { withTransaction } from "./transaction.js";
import { truncateDataTables } from "./truncate.js";

// Demo data for the public site (issue 020, docs/design.md "Public demo
// without moderation"). `npm run seed` adds it; the nightly reset empties
// every table and adds it again.

// The published demo login. NOT a secret: it is printed in the README on
// purpose, so visitors can try booking without signing up. Anyone can use
// (and mess up) this account; the nightly reset puts it back.
export const DEMO_ATTENDEE = { email: "demo@example.com", password: "demo-password" } as const;
const DEMO_ATTENDEE_NAME = "Demo Attendee";

// Everyone else the seed creates. Their password is random, never stored or
// printed, so nobody can log in as them (in particular as the organizers,
// who could otherwise edit or cancel the demo events for everyone).
const ORGANIZERS = [
  { key: "tech", email: "riverside-tech@demo.example.com", displayName: "Riverside Tech Meetup" },
  { key: "arts", email: "northside-arts@demo.example.com", displayName: "Northside Arts Collective" },
] as const;
const ATTENDEE_NAMES = ["Priya N.", "Tom B.", "Lena K.", "Omar H.", "Sofia R.", "Jack W.", "Mei L.", "Daniel O."];
const SEEDED_ATTENDEES = ATTENDEE_NAMES.map((displayName, i) => ({
  email: `attendee${i + 1}@demo.example.com`,
  displayName,
}));

type DemoEvent = {
  organizer: (typeof ORGANIZERS)[number]["key"];
  title: string;
  description: string;
  location: string;
  // When, relative to the run: midnight UTC of today + days, + hour:minute UTC.
  days: number;
  time: [hour: number, minute: number];
  totalSeats: number;
  // The first N seeded attendees book it.
  bookings: number;
  // The demo attendee holds a booking too, so "My bookings" isn't empty.
  demoAttendeeBooks?: boolean;
};

// days >= 2, so even a run at 23:59 UTC leaves every event more than a day ahead.
const EVENTS: DemoEvent[] = [
  {
    organizer: "tech",
    title: "Intro to PostgreSQL indexing",
    description:
      "How B-tree indexes work, when Postgres uses them, and how to read EXPLAIN ANALYZE. Bring a laptop with Postgres installed if you want to follow along.",
    location: "Riverside Library, Room 2",
    days: 3,
    time: [18, 0],
    totalSeats: 40,
    bookings: 6,
    demoAttendeeBooks: true,
  },
  {
    organizer: "tech",
    title: "TypeScript for backend developers (workshop)",
    description:
      "A hands-on afternoon: strict mode, narrowing, and validating untrusted input at the edges of a Node.js API. Beginners welcome.",
    location: "The Foundry co-working space, 14 Mill Lane",
    days: 6,
    time: [13, 30],
    totalSeats: 25,
    bookings: 8,
  },
  {
    organizer: "tech",
    title: "Lightning talks: things that broke in production",
    description:
      "Five-minute stories of outages, near misses and what we learned. Sign up on the night if you want to give a talk.",
    location: "Riverside Library, Main Hall",
    days: 10,
    time: [18, 30],
    totalSeats: 60,
    bookings: 3,
  },
  {
    // The "1 seat left" event: 8 seats, 7 booked.
    organizer: "tech",
    title: "System design study group",
    description:
      "A small group working through one classic design question per session. This week: a URL shortener, from one server to many.",
    location: "Café Lumen, upstairs room",
    days: 14,
    time: [19, 0],
    totalSeats: 8,
    bookings: 7,
  },
  {
    organizer: "tech",
    title: "Open-source contribution sprint",
    description:
      "Pick a beginner-friendly issue in a real project and get it merged with help from experienced maintainers. Lunch provided.",
    location: "The Foundry co-working space, 14 Mill Lane",
    days: 21,
    time: [10, 0],
    totalSeats: 30,
    bookings: 2,
  },
  {
    organizer: "arts",
    title: "Watercolour basics for beginners",
    description: "Washes, layering and colour mixing in two relaxed hours. All materials included.",
    location: "Northside Community Hall",
    days: 4,
    time: [16, 0],
    totalSeats: 15,
    bookings: 5,
    demoAttendeeBooks: true,
  },
  {
    organizer: "arts",
    title: "Jazz evening in the courtyard",
    description: "A local trio plays standards under the lights. Bring a blanket; drinks available at the bar.",
    location: "Northside Community Hall, courtyard",
    days: 8,
    time: [19, 30],
    totalSeats: 120,
    bookings: 8,
  },
  {
    organizer: "arts",
    title: "Street photography walk",
    description:
      "A two-hour walk through the old town with a working photographer: composition, light and asking strangers for a portrait.",
    location: "Meet at the Old Town clock tower",
    days: 12,
    time: [9, 30],
    totalSeats: 12,
    bookings: 4,
  },
];

export const DEMO_EVENT_COUNT = EVENTS.length;

export type SeedOptions = {
  // The moment the seed counts from. Default: the real time.
  now?: Date;
  // bcrypt cost for the seeded passwords: 10 in the CLIs, 4 in tests.
  bcryptCost: number;
};

// Same number in every run, so two seeds started at once wait for each
// other instead of both deleting and inserting (which could leave the demo
// events twice). hashtext turns the name into the integer Postgres wants.
const SEED_LOCK = "event-booking:demo-seed";

// Add the demo data, or put it back the way the seed makes it. Idempotent:
// running it twice leaves the same users, events and bookings.
export async function seedDemo(db: pg.Pool, options: SeedOptions): Promise<void> {
  const hashes = await hashPasswords(options.bcryptCost);
  await withTransaction(db, (client) => writeSeed(client, hashes, options.now ?? new Date()));
}

// The nightly reset: empty every data table, then seed, in ONE transaction.
// If the seed fails, the TRUNCATE rolls back too and yesterday's data stays,
// instead of leaving an empty site. (TRUNCATE is transactional in Postgres.)
export async function resetDemo(db: pg.Pool, options: SeedOptions): Promise<void> {
  // Hash before the transaction opens: bcrypt is slow on purpose, and
  // TRUNCATE locks every table until COMMIT, so keep the transaction short.
  const hashes = await hashPasswords(options.bcryptCost);
  await withTransaction(db, async (client) => {
    await truncateDataTables(client);
    await writeSeed(client, hashes, options.now ?? new Date());
  });
}

type Hashes = { demoAttendee: string; nobody: string };

async function hashPasswords(cost: number): Promise<Hashes> {
  return {
    demoAttendee: await bcrypt.hash(DEMO_ATTENDEE.password, cost),
    // One random password for every account nobody should log in to. It
    // only ever exists in memory, so it can't be guessed or leaked.
    nobody: await bcrypt.hash(randomBytes(32).toString("hex"), cost),
  };
}

async function writeSeed(client: pg.PoolClient, hashes: Hashes, now: Date): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [SEED_LOCK]);

  // 1. Users: insert, or update if the email exists already (an upsert).
  // Updating keeps the user's id, so nothing that points at them breaks,
  // and it resets the demo attendee's password to the published one.
  // Verified: they can't confirm by email, their addresses have no mailbox.
  const upsert = async (email: string, displayName: string, hash: string): Promise<number> => {
    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO users (email, password_hash, display_name, email_verified_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash,
         display_name = EXCLUDED.display_name, email_verified_at = EXCLUDED.email_verified_at
       RETURNING id`,
      [email, hash, displayName],
    );
    return rows[0]!.id;
  };
  const organizerIds = new Map<string, number>();
  for (const organizer of ORGANIZERS) {
    organizerIds.set(organizer.key, await upsert(organizer.email, organizer.displayName, hashes.nobody));
  }
  const demoAttendeeId = await upsert(DEMO_ATTENDEE.email, DEMO_ATTENDEE_NAME, hashes.demoAttendee);
  const attendeeIds: number[] = [];
  for (const attendee of SEEDED_ATTENDEES) {
    attendeeIds.push(await upsert(attendee.email, attendee.displayName, hashes.nobody));
  }

  // 2. Remove the demo organizers' events from an earlier run, with every
  // booking of them (anyone's), and any stored idempotent answer that points
  // at one of those bookings (a replay would otherwise return a booking that
  // no longer exists). The app itself never hard-deletes; the seed does,
  // because it owns these rows and wants them back exactly as it made them.
  // Other users' events are left alone.
  const { rows: oldEvents } = await client.query<{ id: number }>(
    "SELECT id FROM events WHERE organizer_id = ANY($1::integer[])",
    [[...organizerIds.values()]],
  );
  const oldEventIds = oldEvents.map((row) => row.id);
  await client.query(
    "DELETE FROM idempotency_keys WHERE (response_body->>'eventId')::integer = ANY($1::integer[])",
    [oldEventIds],
  );
  await client.query("DELETE FROM bookings WHERE event_id = ANY($1::integer[])", [oldEventIds]);
  await client.query("DELETE FROM events WHERE id = ANY($1::integer[])", [oldEventIds]);

  // 3. Events, dated from `now`, with seats_booked = 0 for now.
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const newEventIds: number[] = [];
  for (const event of EVENTS) {
    const [hour, minute] = event.time;
    const startsAt = new Date(today + ((event.days * 24 + hour) * 60 + minute) * 60_000);
    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO events (organizer_id, title, description, location, starts_at, total_seats)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [organizerIds.get(event.organizer), event.title, event.description, event.location, startsAt, event.totalSeats],
    );
    const eventId = rows[0]!.id;
    newEventIds.push(eventId);

    // 4. Bookings: plain inserts (the booking gate's rules hold by
    // construction: every event is upcoming and has room).
    const bookers = attendeeIds.slice(0, event.bookings);
    if (event.demoAttendeeBooks) bookers.push(demoAttendeeId);
    for (const userId of bookers) {
      await client.query("INSERT INTO bookings (event_id, user_id) VALUES ($1, $2)", [eventId, userId]);
    }
  }

  // 5. The derived counter, computed from the bookings themselves, so it
  // can't disagree with them (the invariant every booking test checks).
  // The CHECK seats_booked <= total_seats would refuse an overfull event.
  await client.query(
    `UPDATE events e SET seats_booked =
       (SELECT count(*) FROM bookings b WHERE b.event_id = e.id AND b.status = 'active')
     WHERE e.id = ANY($1::integer[])`,
    [newEventIds],
  );
}
