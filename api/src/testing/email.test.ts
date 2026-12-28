import { describe, expect, it } from "vitest";
import { useTestApp } from "./app.js";

const email = { to: "ada@example.com", subject: "Hello", text: "Hi" };

describe("the fake email sender of useTestApp", () => {
  const { emails } = useTestApp();

  it("remembers what was sent", async () => {
    await emails.send(email);

    expect(emails.sent).toEqual([email]);
  });

  it("can be told to fail, and then records nothing", async () => {
    emails.failWith(new Error("Brevo is down"));

    await expect(emails.send(email)).rejects.toThrow("Brevo is down");
    expect(emails.sent).toEqual([]);

    emails.failWith(null);
    await emails.send(email);
    expect(emails.sent).toHaveLength(1);

    // Left failing on purpose: the next test must not notice.
    emails.failWith(new Error("Brevo is down"));
  });

  it("starts every test empty and working", async () => {
    expect(emails.sent).toEqual([]);
    await expect(emails.send(email)).resolves.toBeUndefined();
  });
});
