import { describe, expect, it } from "vitest";
import { isPlainLeftClick, matchPath, matchRoute, pageTitle } from "./router";

describe("matchPath", () => {
  it("matches a fixed path exactly", () => {
    expect(matchPath("/login", "/login")).toEqual({});
    expect(matchPath("/login", "/logins")).toBeNull();
    expect(matchPath("/", "/")).toEqual({});
    expect(matchPath("/", "/login")).toBeNull();
  });

  it("captures :params, decoded", () => {
    expect(matchPath("/events/:id", "/events/42")).toEqual({ id: "42" });
    expect(matchPath("/events/:id", "/events/a%20b")).toEqual({ id: "a b" });
  });

  it("does not match a missing param or extra segments", () => {
    expect(matchPath("/events/:id", "/events")).toBeNull();
    expect(matchPath("/events/:id", "/events/")).toBeNull();
    expect(matchPath("/events/:id", "/events/42/edit")).toBeNull();
  });

  it("ignores one trailing slash", () => {
    expect(matchPath("/login", "/login/")).toEqual({});
  });

  it("does not crash on a malformed percent-encoding", () => {
    expect(matchPath("/events/:id", "/events/%E0%A4%A")).toBeNull();
  });
});

describe("matchRoute", () => {
  it("knows the home and login screens", () => {
    expect(matchRoute("/")).toEqual({ name: "home" });
    expect(matchRoute("/login")).toEqual({ name: "login" });
  });

  it("knows the event page and My events", () => {
    expect(matchRoute("/events/42")).toEqual({ name: "event", id: "42" });
    expect(matchRoute("/my-events")).toEqual({ name: "myEvents" });
  });

  it("knows the edit screen", () => {
    expect(matchRoute("/events/42/edit")).toEqual({ name: "editEvent", id: "42" });
  });

  it("knows My bookings", () => {
    expect(matchRoute("/my-bookings")).toEqual({ name: "myBookings" });
    expect(matchRoute("/my-bookings/")).toEqual({ name: "myBookings" });
  });

  it("knows the account page", () => {
    expect(matchRoute("/account")).toEqual({ name: "account" });
    expect(pageTitle({ name: "account" })).toBe("Your account · Event booking");
  });

  it("knows the password reset screens", () => {
    expect(matchRoute("/forgot-password")).toEqual({ name: "forgotPassword" });
    expect(matchRoute("/reset-password")).toEqual({ name: "resetPassword" });
  });

  it("knows the email confirmation screen", () => {
    expect(matchRoute("/verify-email")).toEqual({ name: "verifyEmail" });
  });

  it("falls back to not found", () => {
    expect(matchRoute("/nope")).toEqual({ name: "notFound" });
  });
});

describe("pageTitle", () => {
  it("names the page first, so browser tabs can be told apart", () => {
    expect(pageTitle({ name: "home" })).toBe("Event booking");
    expect(pageTitle({ name: "myBookings" })).toBe("My bookings · Event booking");
    expect(pageTitle({ name: "notFound" })).toBe("Page not found · Event booking");
  });
});

describe("isPlainLeftClick", () => {
  const click = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false };

  it("is true for an ordinary left click, which we handle in the app", () => {
    expect(isPlainLeftClick(click)).toBe(true);
  });

  it("is false when the user wants the browser's behaviour (new tab, new window, download)", () => {
    expect(isPlainLeftClick({ ...click, metaKey: true })).toBe(false);
    expect(isPlainLeftClick({ ...click, ctrlKey: true })).toBe(false);
    expect(isPlainLeftClick({ ...click, shiftKey: true })).toBe(false);
    expect(isPlainLeftClick({ ...click, altKey: true })).toBe(false);
    expect(isPlainLeftClick({ ...click, button: 1 })).toBe(false);
    expect(isPlainLeftClick({ ...click, defaultPrevented: true })).toBe(false);
  });
});
