import { describe, expect, it } from "vitest";
import { createLogger } from "./logger.js";

function captureLogger() {
  const lines: string[] = [];
  const logger = createLogger({
    write: (line) => lines.push(line),
    now: () => new Date("2026-12-20T10:00:00.000Z"),
  });
  const entries = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { logger, lines, entries };
}

describe("logger", () => {
  it("writes one JSON line with time, level, message and fields", () => {
    const { logger, lines, entries } = captureLogger();

    logger.info("server started", { port: 3000 });

    expect(lines).toHaveLength(1);
    expect(entries()[0]).toEqual({
      time: "2026-12-20T10:00:00.000Z",
      level: "info",
      msg: "server started",
      port: 3000,
    });
  });

  it("supports warn and error levels", () => {
    const { logger, entries } = captureLogger();

    logger.warn("redis unavailable");
    logger.error("query failed");

    expect(entries().map((entry) => entry.level)).toEqual(["warn", "error"]);
  });

  it("redacts passwords, tokens, authorization headers and secrets at any depth", () => {
    const { logger, entries } = captureLogger();

    logger.info("request", {
      body: { email: "aly@example.com", password: "hunter2" },
      headers: { Authorization: "Bearer abc.def.ghi" },
      accessToken: "abc.def.ghi",
      users: [{ password_hash: "$2b$10$xyz" }],
      JWT_SECRET: "super-secret",
    });

    const serialized = JSON.stringify(entries()[0]);
    for (const secret of ["hunter2", "abc.def.ghi", "$2b$10$xyz", "super-secret"]) {
      expect(serialized).not.toContain(secret);
    }
    expect(entries()[0]).toMatchObject({
      body: { email: "aly@example.com", password: "[REDACTED]" },
      headers: { Authorization: "[REDACTED]" },
      users: [{ password_hash: "[REDACTED]" }],
    });
  });

  it("does not let fields overwrite time, level or msg", () => {
    const { logger, entries } = captureLogger();

    logger.error("query failed", { time: "fake", level: "info", msg: "fake" });

    expect(entries()[0]).toMatchObject({
      time: "2026-12-20T10:00:00.000Z",
      level: "error",
      msg: "query failed",
    });
  });

  it("does not modify the object it was given", () => {
    const { logger } = captureLogger();
    const body = { password: "hunter2" };

    logger.info("request", { body });

    expect(body.password).toBe("hunter2");
  });

  it("serializes errors with name, message and stack", () => {
    const { logger, entries } = captureLogger();

    logger.error("query failed", { err: new TypeError("boom") });

    expect(entries()[0]?.err).toMatchObject({
      name: "TypeError",
      message: "boom",
      stack: expect.stringContaining("boom"),
    });
  });

  it("keeps an error's code and the inner errors of an AggregateError", () => {
    const { logger, entries } = captureLogger();
    const refused = (address: string) =>
      Object.assign(new Error(`connect ECONNREFUSED ${address}`), { code: "ECONNREFUSED" });
    const err = Object.assign(new AggregateError([refused("::1:5432"), refused("127.0.0.1:5432")], ""), {
      code: "ECONNREFUSED",
    });

    logger.warn("health check: database unavailable", { err });

    expect(entries()[0]?.err).toMatchObject({
      name: "AggregateError",
      code: "ECONNREFUSED",
      errors: [
        { message: "connect ECONNREFUSED ::1:5432", code: "ECONNREFUSED" },
        { message: "connect ECONNREFUSED 127.0.0.1:5432", code: "ECONNREFUSED" },
      ],
    });
  });

  it("does not crash on circular objects", () => {
    const { logger, entries } = captureLogger();
    const node: Record<string, unknown> = { name: "a" };
    node.self = node;

    logger.info("circular", { node });

    expect(entries()[0]).toMatchObject({ node: { name: "a", self: "[Circular]" } });
  });
});
