import { describe, expect, it } from "vitest";
import { assertTestTargets, TEST_DATABASE_URL, TEST_REDIS_URL } from "./config.js";

describe("test configuration", () => {
  it("defaults to a separate test database and Redis database 1", () => {
    expect(new URL(TEST_DATABASE_URL).pathname).toBe("/event_booking_test");
    expect(new URL(TEST_REDIS_URL).pathname).toBe("/1");
  });

  it("accepts a database ending in _test and a non-zero Redis database", () => {
    expect(() =>
      assertTestTargets("postgres://u:p@localhost:5432/event_booking_test", "redis://localhost:6379/1"),
    ).not.toThrow();
  });

  it("refuses a database whose name doesn't end in _test", () => {
    expect(() =>
      assertTestTargets("postgres://u:p@localhost:5432/event_booking", "redis://localhost:6379/1"),
    ).toThrow(/event_booking.*_test/);
  });

  it("refuses Redis database 0, written or implied", () => {
    const db = "postgres://u:p@localhost:5432/event_booking_test";

    expect(() => assertTestTargets(db, "redis://localhost:6379/0")).toThrow(/Redis database 0/);
    expect(() => assertTestTargets(db, "redis://localhost:6379")).toThrow(/Redis database 0/);
  });

  it("never prints the password from a URL", () => {
    expect(() =>
      assertTestTargets("postgres://u:hunter2@localhost:5432/prod", "redis://localhost:6379/1"),
    ).not.toThrow(/hunter2/);
  });
});
