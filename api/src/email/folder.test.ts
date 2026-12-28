import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFolderSender } from "./folder.js";

let parent: string;
let dir: string;

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), "emails-"));
  // Doesn't exist yet: the sender must create it.
  dir = join(parent, "emails");
});

afterEach(() => {
  rmSync(parent, { recursive: true, force: true });
});

const contents = () => readdirSync(dir).sort().map((name) => readFileSync(join(dir, name), "utf8"));

describe("folder sender", () => {
  it("writes each email to its own file, also for reserved addresses like the demo users'", async () => {
    const sender = createFolderSender(dir);

    await sender.send({ to: "demo@example.com", subject: "Hello", text: "Hi,\nhttp://localhost:5173/x" });
    await sender.send({ to: "ada@site.dev", subject: "Second", text: "Bye" });

    expect(contents().sort()).toEqual([
      "To: ada@site.dev\nSubject: Second\n\nBye",
      "To: demo@example.com\nSubject: Hello\n\nHi,\nhttp://localhost:5173/x",
    ]);
  });

  it("keeps the subject on one line", async () => {
    await createFolderSender(dir).send({ to: "a@site.dev", subject: "Party\nTo: b@site.dev", text: "x" });

    expect(contents()).toEqual(["To: a@site.dev\nSubject: Party To: b@site.dev\n\nx"]);
  });

  it("names files by time, so the last one is the newest, and never by address", async () => {
    await createFolderSender(dir).send({ to: "ada@site.dev", subject: "x", text: "x" });

    expect(readdirSync(dir)[0]).toMatch(/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[0-9a-f-]{36}\.txt$/);
  });
});
