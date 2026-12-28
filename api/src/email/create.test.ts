import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createLogger } from "../logger.js";
import { createEmailSender } from "./create.js";

const email = { to: "demo@example.com", subject: "Hello", text: "Hi" };

function loggerWithLines() {
  const lines: string[] = [];
  return { lines, logger: createLogger({ write: (line) => lines.push(line) }) };
}

describe("createEmailSender", () => {
  it("without settings: warns once and sends nothing, but callers still work", async () => {
    const { lines, logger } = loggerWithLines();
    const sender = createEmailSender({}, logger);

    await sender.send(email);
    await sender.send(email);

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ level: "warn", msg: expect.stringContaining("email is off") });
  });

  it("with EMAIL_FILE_DIR: writes files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "emails-"));
    try {
      const { logger } = loggerWithLines();

      await createEmailSender({ EMAIL_FILE_DIR: dir, APP_URL: "http://localhost:5173" }, logger).send(email);

      expect(readdirSync(dir)).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("with a Brevo key: says email goes through Brevo, without printing the key or address", () => {
    const { lines, logger } = loggerWithLines();

    createEmailSender({ BREVO_API_KEY: "xkeysib-test", EMAIL_FROM: "events@site.dev", APP_URL: "https://site.dev" }, logger);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("email is on: Brevo");
    expect(lines[0]).not.toMatch(/xkeysib|events@/);
  });
});
