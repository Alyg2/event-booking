import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { AppError, errorHandler } from "./errors.js";
import { createLogger } from "./logger.js";

function appWithFailingRoutes() {
  const lines: string[] = [];
  const logger = createLogger({ write: (line) => lines.push(line) });

  const app = express();
  app.get("/expected", () => {
    throw new AppError(409, "EVENT_FULL", "This event is full");
  });
  app.get("/unexpected", async () => {
    throw new Error("connection to postgres://admin:hunter2@db failed");
  });
  app.use(errorHandler(logger));

  return { app, lines };
}

describe("errorHandler", () => {
  it("turns an AppError into its status and the standard error body", async () => {
    const { app, lines } = appWithFailingRoutes();

    const res = await request(app).get("/expected");

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: { code: "EVENT_FULL", message: "This event is full" } });
    expect(lines).toHaveLength(0);
  });

  it("turns an unexpected error into a generic 500 and logs the details", async () => {
    const { app, lines } = appWithFailingRoutes();

    const res = await request(app).get("/unexpected");

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: { code: "INTERNAL_ERROR", message: "Something went wrong" },
    });
    expect(res.text).not.toContain("hunter2");

    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0] ?? "{}");
    expect(entry).toMatchObject({
      level: "error",
      msg: "unhandled error",
      method: "GET",
      path: "/unexpected",
      err: { message: expect.stringContaining("connection to postgres") },
    });
  });
});
