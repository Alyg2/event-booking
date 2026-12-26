import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { LIVE_UPDATES_CHANNEL, type LiveUpdate } from "../live.js";
import { useTestApp } from "../testing/app.js";
import { TEST_REDIS_URL } from "../testing/config.js";
import { unavailableRedis } from "../testing/redis.js";
import { openSse, startServer, waitFor, type SseClient } from "../testing/sse.js";

// GET /v1/events/:id/stream end to end: real HTTP servers, real Postgres,
// real Redis pub/sub. Two app instances share one Redis, like two API
// servers behind a load balancer.
const a = useTestApp();
const b = useTestApp();

let urlA: string;
let urlB: string;
const servers: Array<() => Promise<void>> = [];
const clients: SseClient[] = [];

beforeAll(async () => {
  for (const [instance, set] of [
    [a, (url: string) => (urlA = url)],
    [b, (url: string) => (urlB = url)],
  ] as const) {
    const server = await startServer(instance.app);
    servers.push(server.close);
    set(server.url);
  }
});

afterEach(() => {
  for (const client of clients.splice(0)) client.close();
  for (const spy of spies.splice(0)) spy.disconnect();
});

afterAll(async () => {
  for (const close of servers) await close();
});

let organizer: { id: number; token: string };
let ann: string;
let bob: string;

beforeEach(async () => {
  const org = await a.createUser({ displayName: "Org" });
  organizer = { id: org.user.id, token: org.accessToken };
  ann = (await a.createUser({ displayName: "Ann" })).accessToken;
  bob = (await a.createUser({ displayName: "Bob" })).accessToken;
});

async function insertEvent(fields: { totalSeats?: number; seatsBooked?: number } = {}): Promise<number> {
  const { rows } = await a.db.query<{ id: number }>(
    `INSERT INTO events (organizer_id, title, location, starts_at, total_seats, seats_booked)
     VALUES ($1, 'Gig', 'Hall', '2030-01-01T19:00:00Z', $2, $3) RETURNING id`,
    [organizer.id, fields.totalSeats ?? 10, fields.seatsBooked ?? 0],
  );
  return rows[0]!.id;
}

// What insertEvent writes, as a live update carries it.
const GIG = { title: "Gig", location: "Hall", startsAt: "2030-01-01T19:00:00.000Z" };

async function versionOf(eventId: number): Promise<number> {
  const { rows } = await a.db.query<{ version: number }>("SELECT version FROM events WHERE id = $1", [eventId]);
  return rows[0]!.version;
}

async function watch(baseUrl: string, eventId: number): Promise<SseClient> {
  const client = await openSse(`${baseUrl}/v1/events/${eventId}/stream`);
  clients.push(client);
  return client;
}

// A spy on the Redis channel: every update published from now on.
const spies: Redis[] = [];
async function listenToChannel(): Promise<LiveUpdate[]> {
  const spy = new Redis(TEST_REDIS_URL);
  spies.push(spy);
  const heard: LiveUpdate[] = [];
  spy.on("message", (_channel: string, message: string) => heard.push(JSON.parse(message) as LiveUpdate));
  await spy.subscribe(LIVE_UPDATES_CHANNEL);
  return heard;
}

function book(token: string, eventId: number, key: string = randomUUID()) {
  return request(a.app)
    .post(`/v1/events/${eventId}/bookings`)
    .set("Authorization", `Bearer ${token}`)
    .set("Idempotency-Key", key);
}

// A change that always publishes, used after a request that must NOT
// publish: if the first message the stream receives is this one, the
// earlier request published nothing. No sleeping needed: Redis delivers
// messages on one channel in the order they were published.
function editTitle(eventId: number) {
  return request(a.app)
    .patch(`/v1/events/${eventId}`)
    .set("Authorization", `Bearer ${organizer.token}`)
    .send({ title: "Gig (edited)" })
    .expect(200);
}

describe("GET /v1/events/:id/stream", () => {
  it("is 404 EVENT_NOT_FOUND in the normal JSON format for an unknown event", async () => {
    const client = await watch(urlA, 999_999);

    expect(client.status).toBe(404);
    expect(client.headers["content-type"]).toMatch(/application\/json/);
    expect(JSON.parse(await client.body())).toEqual({
      error: { code: "EVENT_NOT_FOUND", message: "Event not found" },
    });
  });

  it("is 400 VALIDATION_FAILED for an id that can't be an event id", async () => {
    const res = await request(a.app).get("/v1/events/abc/stream");

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
  });

  it("opens an event stream for an existing event, no login needed", async () => {
    const eventId = await insertEvent();
    const client = await watch(urlA, eventId);

    expect(client.status).toBe(200);
    expect(client.headers["content-type"]).toMatch(/^text\/event-stream/);
    expect(a.live.connectionCount()).toBe(1);
  });

  it("announces a booking with the new version and seat count", async () => {
    const eventId = await insertEvent({ totalSeats: 10 });
    const client = await watch(urlA, eventId);

    await book(ann, eventId).expect(201);

    expect(await client.nextMessage()).toEqual({
      eventId,
      version: await versionOf(eventId),
      seatsLeft: 9,
      status: "scheduled",
      ...GIG,
    });
  });

  it("announces nothing for a booking that is refused (EVENT_FULL)", async () => {
    const eventId = await insertEvent({ totalSeats: 1, seatsBooked: 1 });
    const client = await watch(urlA, eventId);

    await book(ann, eventId).expect(409);
    await editTitle(eventId);

    const first = (await client.nextMessage()) as { version: number };
    expect(first.version).toBe(await versionOf(eventId));
  });

  it("never announces a rolled-back booking (seat taken, then the INSERT fails)", async () => {
    const eventId = await insertEvent({ totalSeats: 10 });
    await book(ann, eventId).expect(201);
    const client = await watch(urlA, eventId);

    // Ann already holds a seat and seats are left: the gate UPDATE takes a
    // second seat, then the one-active-booking index refuses the INSERT and
    // the whole transaction rolls back.
    const second = await book(ann, eventId).expect(409);
    expect(second.body.error.code).toBe("ALREADY_BOOKED");
    await editTitle(eventId);

    expect(await client.nextMessage()).toEqual({
      eventId,
      version: await versionOf(eventId),
      seatsLeft: 9,
      status: "scheduled",
      ...GIG,
      title: "Gig (edited)",
    });
  });

  it("announces nothing for an idempotent replay (it changed nothing)", async () => {
    const eventId = await insertEvent();
    const key = randomUUID();
    await book(ann, eventId, key).expect(201);
    const client = await watch(urlA, eventId);

    await book(ann, eventId, key).expect(201);
    await editTitle(eventId);

    const first = (await client.nextMessage()) as { version: number };
    expect(first.version).toBe(await versionOf(eventId));
  });

  it("announces a cancelled booking with the seat given back, and not its repeat", async () => {
    const eventId = await insertEvent({ totalSeats: 10 });
    const booked = await book(ann, eventId).expect(201);
    const client = await watch(urlA, eventId);
    const cancel = () =>
      request(a.app).post(`/v1/bookings/${booked.body.id}/cancel`).set("Authorization", `Bearer ${ann}`).expect(200);

    await cancel();
    expect(await client.nextMessage()).toEqual({
      eventId,
      version: await versionOf(eventId),
      seatsLeft: 10,
      status: "scheduled",
      ...GIG,
    });

    await cancel();
    await editTitle(eventId);
    const next = (await client.nextMessage()) as { version: number };
    expect(next.version).toBe(await versionOf(eventId));
  });

  it("announces a cancelled event, and not its repeat", async () => {
    const eventId = await insertEvent({ totalSeats: 10, seatsBooked: 3 });
    const client = await watch(urlA, eventId);
    const cancel = () =>
      request(a.app).post(`/v1/events/${eventId}/cancel`).set("Authorization", `Bearer ${organizer.token}`).expect(200);

    await cancel();
    const version = await versionOf(eventId);
    expect(await client.nextMessage()).toEqual({ eventId, version, seatsLeft: 7, status: "cancelled", ...GIG });

    // The repeat changes nothing (same version) and must publish nothing.
    // A cancelled event can't be edited, so the "always publishes" marker
    // is a booking on another event, and we listen to the Redis channel
    // itself: one connection receives everything in publish order, so once
    // the marker is heard, anything published before it has been too.
    const heard = await listenToChannel();
    await cancel();
    expect(await versionOf(eventId)).toBe(version);
    const otherId = await insertEvent();
    await book(ann, otherId).expect(201);
    await waitFor(() => heard.some((update) => update.eventId === otherId));
    expect(heard.filter((update) => update.eventId === eventId)).toEqual([]);
  });

  it("announces an edit (here: more seats)", async () => {
    const eventId = await insertEvent({ totalSeats: 10, seatsBooked: 4 });
    const client = await watch(urlA, eventId);

    await request(a.app)
      .patch(`/v1/events/${eventId}`)
      .set("Authorization", `Bearer ${organizer.token}`)
      .send({ totalSeats: 20 })
      .expect(200);

    expect(await client.nextMessage()).toEqual({
      eventId,
      version: await versionOf(eventId),
      seatsLeft: 16,
      status: "scheduled",
      ...GIG,
    });
  });

  // PRD user story 7: the page updates live when the time or place changes.
  it("announces an edit of the place and time with the new values", async () => {
    const eventId = await insertEvent();
    const client = await watch(urlA, eventId);

    await request(a.app)
      .patch(`/v1/events/${eventId}`)
      .set("Authorization", `Bearer ${organizer.token}`)
      .send({ location: "Big Hall", startsAt: "2030-02-01T20:30:00Z" })
      .expect(200);

    expect(await client.nextMessage()).toEqual({
      eventId,
      version: await versionOf(eventId),
      seatsLeft: 10,
      status: "scheduled",
      title: "Gig",
      location: "Big Hall",
      startsAt: "2030-02-01T20:30:00.000Z",
    });
  });

  it("announces nothing for a refused edit", async () => {
    const eventId = await insertEvent({ totalSeats: 10, seatsBooked: 4 });
    const client = await watch(urlA, eventId);

    await request(a.app)
      .patch(`/v1/events/${eventId}`)
      .set("Authorization", `Bearer ${organizer.token}`)
      .send({ totalSeats: 2 })
      .expect(409);
    await editTitle(eventId);

    const first = (await client.nextMessage()) as { version: number; seatsLeft: number };
    expect(first).toMatchObject({ version: await versionOf(eventId), seatsLeft: 6 });
  });

  it("two instances: a booking through instance A reaches a stream on instance B", async () => {
    const eventId = await insertEvent({ totalSeats: 5 });
    const onB = await watch(urlB, eventId);
    expect(b.live.connectionCount()).toBe(1);
    expect(a.live.connectionCount()).toBe(0);

    // Booked through A (book() uses a.app); the stream is on B.
    await book(bob, eventId).expect(201);

    expect(await onB.nextMessage()).toEqual({
      eventId,
      version: await versionOf(eventId),
      seatsLeft: 4,
      status: "scheduled",
      ...GIG,
    });
  });

  it("forgets the connection when the browser goes away", async () => {
    const eventId = await insertEvent();
    const client = await watch(urlA, eventId);
    expect(a.live.connectionCount()).toBe(1);

    client.close();

    await waitFor(() => a.live.connectionCount() === 0);
  });
});

describe("with Redis down", () => {
  const down = useTestApp({ appRedis: unavailableRedis() });

  it("a booking still succeeds; the lost live update is only logged", async () => {
    const org = await down.createUser();
    const user = await down.createUser();
    const { rows } = await down.db.query<{ id: number }>(
      `INSERT INTO events (organizer_id, title, location, starts_at, total_seats)
       VALUES ($1, 'Gig', 'Hall', '2030-01-01T19:00:00Z', 10) RETURNING id`,
      [org.user.id],
    );
    const eventId = rows[0]!.id;

    await request(down.app)
      .post(`/v1/events/${eventId}/bookings`)
      .set("Authorization", `Bearer ${user.accessToken}`)
      .set("Idempotency-Key", randomUUID())
      .expect(201);

    // publish() runs after the response; give it until the log line shows.
    await waitFor(() => down.logs.some((line) => line.includes("live update not published")));
  });
});
