import { describe, expect, it } from "vitest";
import { createBackground } from "./background.js";
import { createLogger } from "./logger.js";

function setup() {
  const logs: string[] = [];
  const background = createBackground(createLogger({ write: (line) => logs.push(line) }));
  return { background, logs };
}

describe("background work", () => {
  it("doesn't make the caller wait, and idle() resolves once everything has finished", async () => {
    const { background } = setup();
    const events: string[] = [];
    let finish = () => {};
    const blocked = new Promise<void>((resolve) => (finish = resolve));

    background.run("slow job", async () => {
      await blocked;
      events.push("job done");
    });
    events.push("caller went on");
    const idle = background.idle().then(() => events.push("idle"));
    finish();
    await idle;

    expect(events).toEqual(["caller went on", "job done", "idle"]);
  });

  it("idle() also waits for work started by other work", async () => {
    const { background } = setup();
    let innerDone = false;

    background.run("outer", async () => {
      background.run("inner", async () => {
        await new Promise((resolve) => setImmediate(resolve));
        innerDone = true;
      });
    });
    await background.idle();

    expect(innerDone).toBe(true);
  });

  // An unhandled rejection would stop the whole server.
  it.each([
    ["rejects", () => Promise.reject(new Error("Brevo answered 500"))],
    [
      "throws at once",
      () => {
        throw new Error("Brevo answered 500");
      },
    ],
  ])("logs a failure instead of throwing it, when the work %s", async (_how, work) => {
    const { background, logs } = setup();

    background.run("send an email", work);
    await background.idle();

    expect(logs.map((line) => JSON.parse(line))).toMatchObject([
      { level: "error", msg: "background work failed", work: "send an email", err: { message: "Brevo answered 500" } },
    ]);
  });

  it("idle() resolves at once when there is nothing to do", async () => {
    await expect(setup().background.idle()).resolves.toBeUndefined();
  });
});
