import { describe, expect, it } from "vitest";
import { fetchHealth, systemStatus } from "./health";

// A fake fetch that answers every request with the given status and JSON body.
function respondWith(status: number, body: unknown): typeof fetch {
  return async () => new Response(JSON.stringify(body), { status });
}

describe("fetchHealth", () => {
  it("calls /v1/health", async () => {
    let calledWith = "";
    const fetchFn: typeof fetch = async (input) => {
      calledWith = String(input);
      return new Response(JSON.stringify({ db: "ok", redis: "ok" }), { status: 200 });
    };

    await fetchHealth(fetchFn);

    expect(calledWith).toBe("/v1/health");
  });

  it("returns the database and Redis status and the instance when the API is healthy", async () => {
    const health = await fetchHealth(respondWith(200, { db: "ok", redis: "degraded", instance: "api-2" }));

    expect(health).toEqual({ status: "ok", db: "ok", redis: "degraded", instance: "api-2" });
  });

  it("says something friendly for an error response", async () => {
    const health = await fetchHealth(
      respondWith(503, { error: { code: "DATABASE_UNAVAILABLE", message: "Database is unavailable" } }),
    );

    expect(health).toEqual({ status: "error", message: "Something went wrong on our side. Please try again in a moment." });
  });

  it("does the same when an error response isn't in our format", async () => {
    const fetchFn: typeof fetch = async () => new Response("Bad Gateway", { status: 502 });

    const health = await fetchHealth(fetchFn);

    expect(health).toEqual({ status: "error", message: "Something went wrong on our side. Please try again in a moment." });
  });

  it("reports the API as unreachable when the request itself fails", async () => {
    const fetchFn: typeof fetch = async () => {
      throw new TypeError("Failed to fetch");
    };

    const health = await fetchHealth(fetchFn);

    expect(health).toEqual({ status: "error", message: "We can't reach the server. Check your connection and try again." });
  });
});

describe("systemStatus", () => {
  it("is normal when everything is up, naming the instance in the details", () => {
    expect(systemStatus({ status: "ok", db: "ok", redis: "ok", instance: "api-2" })).toEqual({
      level: "ok",
      text: "All systems normal",
      details: "Database: ok. Redis: ok. Served by: api-2.",
    });
  });

  it("admits it when Redis is down: the site works, without its extras", () => {
    const status = systemStatus({ status: "ok", db: "ok", redis: "degraded", instance: "api-1" });

    expect(status.level).toBe("degraded");
    expect(status.text).toBe("Running, with some features limited");
    expect(status.details).toContain("Redis: degraded");
  });

  it("reports a problem when the API is down", () => {
    expect(systemStatus({ status: "error", message: "We can't reach the server." })).toEqual({
      level: "down",
      text: "Some things may not work right now",
      details: "We can't reach the server.",
    });
  });
});
