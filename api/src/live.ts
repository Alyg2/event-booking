import type { Response } from "express";
import type { Redis } from "ioredis";
import { z } from "zod";
import type { Logger } from "./logger.js";

// Live seat counts (PRD "Live updates", deep module #8).
//
// After a change to an event commits, the service calls publish(). That
// sends one message to a Redis pub/sub channel. EVERY API instance is
// subscribed to that channel, and each one writes the message to the SSE
// connections it holds itself for that event. So a booking handled by
// instance A reaches a browser connected to instance B.
//
// Messages carry absolute values plus the event's version, never "one seat
// fewer": a lost or repeated message is corrected by the next one, and the
// browser ignores anything older than what it already has.
//
// Every message carries the whole "live" part of the event: seats, status,
// title, place and time (PRD user story 7: the page updates live when the
// event is cancelled or its time or place changes). All short fields, so
// every publisher can send all of them. The description is left out: it can
// be long, is sent to every watcher, and the next fetch brings it.

// One Redis channel for every event; each instance filters by eventId.
export const LIVE_UPDATES_CHANNEL = "event-updates";

const liveUpdateSchema = z.object({
  eventId: z.number().int(),
  version: z.number().int(),
  seatsLeft: z.number().int(),
  status: z.enum(["scheduled", "cancelled"]),
  title: z.string(),
  location: z.string(),
  // ISO 8601 UTC, as the REST API returns it.
  startsAt: z.string(),
});

export type LiveUpdate = z.infer<typeof liveUpdateSchema>;

export type LiveUpdates = {
  // Announce a committed change. Never throws: a live update is a hint, and
  // the change it describes is already committed, so a Redis outage must
  // not turn a successful request into an error. Failures are logged.
  publish(update: LiveUpdate): Promise<void>;
  // Turn this response into an SSE stream for eventId. The caller has
  // already checked that the event exists.
  openStream(eventId: number, res: Response): void;
  // How many SSE connections this instance holds (for tests and checks).
  connectionCount(): number;
  // Resolves once Redis has confirmed the subscription, i.e. from then on
  // this instance receives every update. Tests wait for it before
  // publishing; the app doesn't need to (it starts in milliseconds and
  // browsers refetch on connect anyway).
  ready: Promise<void>;
  // Stop listening and end every open stream (graceful shutdown: an SSE
  // response never ends on its own, so it would hold server.close() up).
  close(): Promise<void>;
};

type LiveDeps = {
  // A normal client, used for PUBLISH.
  publisher: Redis;
  // A connection of its own: once a Redis connection runs SUBSCRIBE it is in
  // "subscriber mode" and may only run (P)SUBSCRIBE/UNSUBSCRIBE/PING/QUIT,
  // so it can't be the one the rate limiter uses.
  subscriber: Redis;
  logger: Logger;
  // How often to send a ": ping" comment. Proxies and load balancers close
  // connections that look idle (often after 30-60 s); 25 s stays under that.
  heartbeatMs?: number;
};

export function createLiveUpdates({ publisher, subscriber, logger, heartbeatMs = 25_000 }: LiveDeps): LiveUpdates {
  // This instance's open streams, per event. A Set per event, so a message
  // for event 7 only touches the browsers watching event 7.
  const streams = new Map<number, Set<Response>>();
  // Every open stream's cleanup, so close() can end them all.
  const cleanups = new Set<() => void>();

  function onMessage(channel: string, message: string) {
    if (channel !== LIVE_UPDATES_CHANNEL) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      parsed = undefined;
    }
    const result = liveUpdateSchema.safeParse(parsed);
    if (!result.success) {
      logger.warn("ignored a malformed live update");
      return;
    }
    const watchers = streams.get(result.data.eventId);
    if (!watchers) return;
    // Re-serialise the validated object, so only these fields are
    // ever written to a browser.
    const frame = `data: ${JSON.stringify(result.data)}\n\n`;
    for (const res of watchers) res.write(frame);
  }

  subscriber.on("message", onMessage);
  // SUBSCRIBE is sent once here; if the connection drops, ioredis
  // re-subscribes by itself when it reconnects (autoResubscribe, on by
  // default). Updates published while it was down are lost: pub/sub keeps
  // nothing. That's fine because browsers refetch the event on reconnect.
  const ready = subscriber.subscribe(LIVE_UPDATES_CHANNEL).then(() => undefined);
  // Don't crash on an unhandled rejection if nobody awaits ready.
  ready.catch((err: unknown) => logger.warn("live updates: subscribe failed", { err }));

  return {
    async publish(update) {
      try {
        await publisher.publish(LIVE_UPDATES_CHANNEL, JSON.stringify(update));
      } catch (err) {
        logger.warn("live update not published", { err, eventId: update.eventId });
      }
    },

    openStream(eventId, res) {
      // Register first, then send the headers: once the client sees the
      // headers, it is guaranteed to receive every later update.
      let watchers = streams.get(eventId);
      if (!watchers) {
        watchers = new Set();
        streams.set(eventId, watchers);
      }
      watchers.add(res);

      res.status(200);
      res.set({
        "Content-Type": "text/event-stream; charset=utf-8",
        // Never cache, and no-transform tells proxies not to compress or
        // buffer it (a compressed stream would arrive in big late lumps).
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        // nginx (issue 022) buffers responses by default; this header turns
        // that off for this response, so each message goes out at once.
        "X-Accel-Buffering": "no",
      });
      // Send the headers now, without waiting for the first message.
      res.flushHeaders();

      // A comment line (starts with ":"): EventSource ignores it, but the
      // bytes keep idle-timeout proxies from cutting the connection.
      const heartbeat = setInterval(() => res.write(": ping\n\n"), heartbeatMs);

      // Cleanup, exactly once, whoever triggers it: the browser leaving
      // (the socket closes) or close() at shutdown. Without it every closed
      // tab would leave a Response and a timer behind: a memory leak, and
      // writes to dead sockets.
      let cleanedUp = false;
      function cleanup() {
        if (cleanedUp) return;
        cleanedUp = true;
        clearInterval(heartbeat);
        cleanups.delete(cleanup);
        const set = streams.get(eventId);
        set?.delete(res);
        if (set?.size === 0) streams.delete(eventId);
      }
      cleanups.add(cleanup);
      // 'close' on the response fires when the connection goes away, and
      // also after we end it ourselves: the one event that fires in every case.
      res.on("close", cleanup);
    },

    connectionCount() {
      let count = 0;
      for (const set of streams.values()) count += set.size;
      return count;
    },

    ready,

    async close() {
      subscriber.off("message", onMessage);
      // End every stream: the browser's EventSource sees the end and
      // reconnects (to another instance, behind a load balancer).
      for (const set of streams.values()) for (const res of set) res.end();
      for (const cleanup of [...cleanups]) cleanup();
      await subscriber.unsubscribe(LIVE_UPDATES_CHANNEL).catch(() => {});
    },
  };
}
