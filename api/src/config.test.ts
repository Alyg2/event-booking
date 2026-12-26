import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "./config.js";

const validEnv = {
  DATABASE_URL: "postgres://user:pass@localhost:5432/db",
  REDIS_URL: "redis://localhost:6379/0",
  JWT_SECRET: "a".repeat(32),
  TRUST_PROXY_HOPS: "1",
  PORT: "4000",
};

describe("loadConfig", () => {
  it("returns typed config for a valid environment", () => {
    const config = loadConfig(validEnv);

    expect(config).toEqual({
      DATABASE_URL: "postgres://user:pass@localhost:5432/db",
      REDIS_URL: "redis://localhost:6379/0",
      JWT_SECRET: "a".repeat(32),
      TRUST_PROXY_HOPS: 1,
      PORT: 4000,
    });
  });

  it("defaults PORT to 3000", () => {
    const { PORT, ...withoutPort } = validEnv;

    expect(loadConfig(withoutPort).PORT).toBe(3000);
  });

  it("names every missing variable", () => {
    expect(() => loadConfig({})).toThrow(ConfigError);

    try {
      loadConfig({});
    } catch (error) {
      const message = (error as ConfigError).message;
      for (const name of ["DATABASE_URL", "REDIS_URL", "JWT_SECRET", "TRUST_PROXY_HOPS"]) {
        expect(message).toContain(name);
      }
    }
  });

  it("names an invalid variable without printing its value", () => {
    const secret = "too-short-secret";

    expect(() => loadConfig({ ...validEnv, JWT_SECRET: secret })).toThrow(/JWT_SECRET/);
    expect(() => loadConfig({ ...validEnv, JWT_SECRET: secret })).not.toThrow(secret);
  });

  it("accepts an optional WEB_DIST_DIR (the built web app, set in production)", () => {
    expect(loadConfig(validEnv).WEB_DIST_DIR).toBeUndefined();
    expect(loadConfig({ ...validEnv, WEB_DIST_DIR: "/app/web/dist" }).WEB_DIST_DIR).toBe("/app/web/dist");
  });

  it("accepts an optional INSTANCE_ID (names this server in /v1/health)", () => {
    expect(loadConfig(validEnv).INSTANCE_ID).toBeUndefined();
    expect(loadConfig({ ...validEnv, INSTANCE_ID: "api-1" }).INSTANCE_ID).toBe("api-1");
  });

  it("rejects an empty INSTANCE_ID", () => {
    expect(() => loadConfig({ ...validEnv, INSTANCE_ID: "" })).toThrow(/INSTANCE_ID/);
  });

  it("rejects a negative TRUST_PROXY_HOPS", () => {
    expect(() => loadConfig({ ...validEnv, TRUST_PROXY_HOPS: "-1" })).toThrow(/TRUST_PROXY_HOPS/);
  });
});
