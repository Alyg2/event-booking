import express from "express";
import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createLiveUpdates, LIVE_UPDATES_CHANNEL, type LiveUpdates } from "./live.js";
import { createLogger } from "./logger.js";
import { TEST_REDIS_URL } from "./testing/config.js";
import { unavailableRedis } from "./testing/redis.js";
import { openSse, startServer, waitFor, type SseClient } from "./testing/sse.js";

// The live-updates module on its own, with a real Redis and a real HTTP
// server: openStream is mounted on a bare route, so no database is involved.

const publisher = new Redis(TEST_REDIS_URL);
const logs: string[] = [];
const logger = createLogger({ write: (line) => logs.push(line) });

type Instance = { live: LiveUpdates; subscriber: Redis; url: string; close: () => Promise<void> };
const instances: Instance[] = [];
const clients: SseClient[] = [];

// One "API instance": its own subscriber connection, its own HTTP server.
async function startInstance(options: { heartbeatMs?: number } = {}): Promise<Instance> {
  const subscriber = new Redis(TEST_REDIS_URL);
  const live = createLiveUpdates({ publisher, subscriber, logger, heartbeatMs: options.heartbeatMs });
  await live.ready;
  const app = express();
  app.get("/events/:id/stream", (req, res) => live.openStream(Number(req.params.id), res));
  const server = await startServer(app);
  const instance = { live, subscriber, ...server };
  instances.push(instance);
  return instance;
}

async function connect(url: string): Promise<SseClient> {
  const client = await openSse(url);
  clients.push(client);
  return client;
}

const update = (eventId: number, version: number) => ({
  eventId,
  version,
  seatsLeft: 10 - version,
  status: "scheduled" as const,
  title: "Gig",
  location: "Hall",
  startsAt: "2030-01-01T19:00:00.000Z",
});

beforeAll(async () => {
  await publisher.ping();
});

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  for (const instance of instances.splice(0)) {
    await instance.live.close();
    await instance.close();
    instance.subscriber.disconnect();
  }
  logs.length = 0;
});

afterAll(() => {
  publisher.disconnect();
});

describe("live updates", () => {
  it("answers with SSE headers that no cache or proxy should hold back", async () => {
    const { url } = await startInstance();
    const client = await connect(`${url}/events/1/stream`);

    expect(client.status).toBe(200);
    expect(client.headers["content-type"]).toMatch(/^text\/event-stream/);
    expect(client.headers["cache-control"]).toBe("no-cache, no-transform");
    expect(client.headers["connection"]).toBe("keep-alive");
    expect(client.headers["x-accel-buffering"]).toBe("no");
  });

  it("writes a published update to the streams of that event only, as a data frame", async () => {
    const { live, url } = await startInstance();
    const watcher = await connect(`${url}/events/1/stream`);
    const other = await connect(`${url}/events/2/stream`);

    await live.publish(update(1, 3));
    await live.publish(update(2, 7));

    expect(await watcher.nextMessage()).toEqual(update(1, 3));
    // The first thing event 2's stream sees is event 2's update: it never
    // got event 1's.
    expect(await other.nextMessage()).toEqual(update(2, 7));
  });

  it("sends every update to every connection watching the event", async () => {
    const { live, url } = await startInstance();
    const a = await connect(`${url}/events/1/stream`);
    const b = await connect(`${url}/events/1/stream`);

    await live.publish(update(1, 4));

    expect(await a.nextMessage()).toEqual(update(1, 4));
    expect(await b.nextMessage()).toEqual(update(1, 4));
  });

  it("fans out through Redis: an update published on one instance reaches streams on another", async () => {
    const one = await startInstance();
    const two = await startInstance();
    const onTwo = await connect(`${two.url}/events/5/stream`);
    const onOne = await connect(`${one.url}/events/5/stream`);

    await one.live.publish(update(5, 2));

    expect(await onTwo.nextMessage()).toEqual(update(5, 2));
    expect(await onOne.nextMessage()).toEqual(update(5, 2));
  });

  it("sends a ': ping' comment every heartbeatMs", async () => {
    const { url } = await startInstance({ heartbeatMs: 20 });
    const client = await connect(`${url}/events/1/stream`);

    expect(await client.next()).toEqual({ kind: "comment", text: "ping" });
    expect(await client.next()).toEqual({ kind: "comment", text: "ping" });
  });

  it("forgets a connection when the client hangs up", async () => {
    const { live, url } = await startInstance({ heartbeatMs: 20 });
    const a = await connect(`${url}/events/1/stream`);
    await connect(`${url}/events/1/stream`);
    expect(live.connectionCount()).toBe(2);

    a.close();

    await waitFor(() => live.connectionCount() === 1);
    // Publishing to the remaining connection still works (no write to the
    // closed one, no error).
    await live.publish(update(1, 1));
    expect(logs.filter((line) => line.includes('"level":"error"'))).toEqual([]);
  });

  it("close() ends every open stream, so a graceful shutdown isn't held up", async () => {
    const { live, url } = await startInstance();
    const client = await connect(`${url}/events/1/stream`);

    await live.close();

    await client.body();
    expect(live.connectionCount()).toBe(0);
  });

  it("ignores a malformed message on the channel and logs a warning", async () => {
    const { live, url } = await startInstance();
    const client = await connect(`${url}/events/1/stream`);

    await publisher.publish(LIVE_UPDATES_CHANNEL, "not json");
    await publisher.publish(LIVE_UPDATES_CHANNEL, JSON.stringify({ eventId: 1 }));
    await live.publish(update(1, 9));

    expect(await client.nextMessage()).toEqual(update(1, 9));
    expect(logs.filter((line) => line.includes("ignored a malformed live update"))).toHaveLength(2);
  });

  it("swallows and logs a failed publish (Redis down): it never throws", async () => {
    const subscriber = new Redis(TEST_REDIS_URL);
    const deadRedis = unavailableRedis();
    const live = createLiveUpdates({ publisher: deadRedis, subscriber, logger });
    try {
      await expect(live.publish(update(1, 1))).resolves.toBeUndefined();
      expect(logs.some((line) => line.includes("live update not published"))).toBe(true);
    } finally {
      await live.close();
      subscriber.disconnect();
      deadRedis.disconnect();
    }
  });
});
