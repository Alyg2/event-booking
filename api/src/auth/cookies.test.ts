import { describe, expect, it } from "vitest";
import { readCookie } from "./cookies.js";

describe("readCookie", () => {
  it("finds one cookie among several", () => {
    expect(readCookie("a=1; refresh_token=abc_-123; b=2", "refresh_token")).toBe("abc_-123");
    expect(readCookie("refresh_token=xyz", "refresh_token")).toBe("xyz");
  });

  it("returns undefined when the header or the cookie is missing or empty", () => {
    expect(readCookie(undefined, "refresh_token")).toBeUndefined();
    expect(readCookie("", "refresh_token")).toBeUndefined();
    expect(readCookie("other=1", "refresh_token")).toBeUndefined();
    expect(readCookie("refresh_token=", "refresh_token")).toBeUndefined();
  });

  it("matches the whole name, not a suffix or prefix", () => {
    expect(readCookie("old_refresh_token=1", "refresh_token")).toBeUndefined();
    expect(readCookie("refresh_token_2=1", "refresh_token")).toBeUndefined();
  });

  it("tolerates odd spacing and keeps '=' inside the value", () => {
    expect(readCookie("  a=1 ;refresh_token = v=w ", "refresh_token")).toBe("v=w");
  });

  it("uses the first one if the name appears twice", () => {
    expect(readCookie("refresh_token=first; refresh_token=second", "refresh_token")).toBe("first");
  });
});
