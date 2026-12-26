import { Redis } from "ioredis";

// A Redis client that can never reach a server: an outage, for fail-open
// tests. Nothing listens on port 1, and every command is rejected at once
// instead of waiting in ioredis's offline queue (enableOfflineQueue: false),
// the same way the production client behaves when Redis is down.
export function unavailableRedis(): Redis {
  const client = new Redis({
    host: "127.0.0.1",
    port: 1,
    lazyConnect: true,
    enableOfflineQueue: false,
    // Don't keep trying to reconnect in the background during the tests.
    retryStrategy: () => null,
  });
  // Connection errors are expected; without a listener ioredis prints them.
  client.on("error", () => {});
  return client;
}
