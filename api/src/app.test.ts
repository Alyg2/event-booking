import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Redis } from "ioredis";
import pg from "pg";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { createLogger } from "./logger.js";

// These tests never touch the database or Redis: neither client connects
// until it is used.
const db = new pg.Pool({ connectionString: "postgres://unused@localhost:1/unused" });
const redis = new Redis({ lazyConnect: true });
const app = createApp({ logger: createLogger({ write: () => {} }), db, redis });

afterAll(async () => {
  await db.end();
  redis.disconnect();
});

describe("app", () => {
  it("returns a JSON 404 for unknown /v1 routes", async () => {
    const res = await request(app).get("/v1/evnts");

    expect(res.status).toBe(404);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.body).toEqual({ error: { code: "NOT_FOUND", message: "Route not found" } });
  });

  it("returns 400 INVALID_JSON for a malformed JSON body", async () => {
    const res = await request(app)
      .post("/v1/events")
      .set("Content-Type", "application/json")
      .send('{"title": ');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: { code: "INVALID_JSON", message: "Request body is not valid JSON" },
    });
  });

  it("sets security headers with helmet", async () => {
    const res = await request(app).get("/v1/evnts");

    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });
});

describe("serving the web app (SPA fallback)", () => {
  // A stand-in for the built web app: index.html plus one asset file.
  const webDistDir = mkdtempSync(join(tmpdir(), "web-dist-"));
  writeFileSync(join(webDistDir, "index.html"), "<!doctype html><title>Event booking</title>");
  mkdirSync(join(webDistDir, "assets"));
  writeFileSync(join(webDistDir, "assets", "app.js"), "console.log('app')");

  const webApp = createApp({ logger: createLogger({ write: () => {} }), db, redis, webDistDir });

  afterAll(() => {
    rmSync(webDistDir, { recursive: true, force: true });
  });

  it("serves index.html at the root", async () => {
    const res = await request(webApp).get("/");

    expect(res.status).toBe(200);
    expect(res.text).toContain("<title>Event booking</title>");
  });

  it("serves index.html for app URLs so a page refresh works", async () => {
    const res = await request(webApp).get("/events/42");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/text\/html/);
    expect(res.text).toContain("<title>Event booking</title>");
  });

  it("serves real static files", async () => {
    const res = await request(webApp).get("/assets/app.js");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/javascript/);
  });

  it("returns 404, not index.html, for a missing file", async () => {
    const res = await request(webApp).get("/assets/old-build.js");

    expect(res.status).toBe(404);
    expect(res.text).not.toContain("<title>Event booking</title>");
  });

  it("still returns the JSON 404 for unknown /v1 routes", async () => {
    const res = await request(webApp).get("/v1/evnts");

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: "NOT_FOUND", message: "Route not found" } });
  });
});
