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
      EMAIL_CHANGE_DELAY_SECONDS: 60,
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

  describe("email settings", () => {
    const brevo = { BREVO_API_KEY: "xkeysib-test", EMAIL_FROM: "events@site.dev", APP_URL: "https://site.dev" };

    it("are all optional", () => {
      const config = loadConfig(validEnv);

      expect(config.BREVO_API_KEY).toBeUndefined();
      expect(config.EMAIL_FILE_DIR).toBeUndefined();
    });

    it("accept Brevo with a from address, or a folder", () => {
      expect(loadConfig({ ...validEnv, ...brevo })).toMatchObject(brevo);

      const folder = { EMAIL_FILE_DIR: ".emails", APP_URL: "http://localhost:5173" };
      expect(loadConfig({ ...validEnv, ...folder })).toMatchObject(folder);
    });

    it("wait 60 s before announcing a changed event, unless told otherwise", () => {
      const delay = (value?: string) =>
        loadConfig({ ...validEnv, EMAIL_CHANGE_DELAY_SECONDS: value }).EMAIL_CHANGE_DELAY_SECONDS;

      expect(delay()).toBe(60);
      expect(delay("0")).toBe(0);
      expect(() => delay("-1")).toThrow(/EMAIL_CHANGE_DELAY_SECONDS/);
      expect(() => delay("soon")).toThrow(/EMAIL_CHANGE_DELAY_SECONDS/);
    });

    it("refuse a Brevo key without EMAIL_FROM, without printing the key", () => {
      const env = { ...validEnv, ...brevo, EMAIL_FROM: undefined };

      expect(() => loadConfig(env)).toThrow(/EMAIL_FROM: required when BREVO_API_KEY is set/);
      expect(() => loadConfig(env)).not.toThrow(/xkeysib/);
    });

    it("refuse any sender without APP_URL, because links need it", () => {
      expect(() => loadConfig({ ...validEnv, ...brevo, APP_URL: undefined })).toThrow(/APP_URL: required/);
      expect(() => loadConfig({ ...validEnv, EMAIL_FILE_DIR: ".emails" })).toThrow(/APP_URL: required/);
    });

    it("refuse Brevo and a folder together: only one can be meant", () => {
      expect(() => loadConfig({ ...validEnv, ...brevo, EMAIL_FILE_DIR: ".emails" })).toThrow(/EMAIL_FILE_DIR/);
    });

    it("refuse an EMAIL_FROM that isn't an address", () => {
      expect(() => loadConfig({ ...validEnv, ...brevo, EMAIL_FROM: "Event booking" })).toThrow(/EMAIL_FROM/);
    });

    it("keep only the origin of APP_URL, so a trailing slash can't break links", () => {
      expect(loadConfig({ ...validEnv, APP_URL: "https://site.dev/" }).APP_URL).toBe("https://site.dev");
    });

    it("refuse an APP_URL that isn't a web address", () => {
      expect(() => loadConfig({ ...validEnv, APP_URL: "site.dev" })).toThrow(/APP_URL/);
      expect(() => loadConfig({ ...validEnv, APP_URL: "javascript:alert(1)" })).toThrow(/APP_URL/);
    });
  });
});
