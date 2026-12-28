import { describe, expect, it } from "vitest";
import { friendlyMessage } from "./messages";

describe("friendlyMessage", () => {
  it("turns field errors into sentences, with the label the form uses", () => {
    expect(friendlyMessage("VALIDATION_FAILED", "startsAt: Must be in the future")).toBe(
      "Start time must be in the future.",
    );
    expect(friendlyMessage("VALIDATION_FAILED", "title: Required; totalSeats: Must be at least 1")).toBe(
      "Title is required. Number of seats must be at least 1.",
    );
  });

  it("names the password fields of the account page", () => {
    expect(friendlyMessage("VALIDATION_FAILED", "newPassword: Must be different from the current one")).toBe(
      "New password must be different from the current one.",
    );
    expect(friendlyMessage("VALIDATION_FAILED", "currentPassword: Required")).toBe("Current password is required.");
  });

  it("names the search box", () => {
    expect(friendlyMessage("VALIDATION_FAILED", "q: Must be at most 10 words")).toBe(
      "Search text must be at most 10 words.",
    );
  });

  it("names the field but hides wording it doesn't know", () => {
    expect(friendlyMessage("VALIDATION_FAILED", "totalSeats: Invalid input: expected number, received null")).toBe(
      "Please check the number of seats.",
    );
  });

  it("stays vague about a field that is on no form", () => {
    expect(friendlyMessage("VALIDATION_FAILED", "cursor: Invalid input")).toBe(
      "Something in that request wasn't right. Please reload the page and try again.",
    );
  });

  it("replaces technical messages", () => {
    expect(friendlyMessage("UNAUTHENTICATED", "Missing or invalid access token")).toBe(
      "Your session has ended. Please log in again.",
    );
    for (const code of ["HTTP_ERROR", "INTERNAL_ERROR", "DATABASE_UNAVAILABLE"]) {
      expect(friendlyMessage(code, "HTTP 502"), code).toBe(
        "Something went wrong on our side. Please try again in a moment.",
      );
    }
  });

  it("keeps messages that are already written for people", () => {
    expect(friendlyMessage("EVENT_FULL", "The event is full")).toBe("The event is full");
  });
});
