import { describe, expect, it } from "vitest";
import { createBrevoSender } from "./brevo.js";

const API_KEY = "xkeysib-test-key";
const email = { to: "ada@site.dev", subject: "Hello", text: "Hi <Ada>,\nhttps://site.dev/x" };

// Stands in for the internet: records each call and answers as told, so no
// test ever contacts Brevo.
function brevoWith(answer: (init: RequestInit) => Promise<Response>, timeoutMs?: number) {
  const calls: { url: string; init: RequestInit }[] = [];
  const sender = createBrevoSender({
    apiKey: API_KEY,
    from: "events@site.dev",
    appUrl: "https://site.dev",
    timeoutMs,
    fetch: async (url, init = {}) => {
      calls.push({ url: String(url), init });
      return answer(init);
    },
  });
  return { sender, calls };
}

const created = async () => Response.json({ messageId: "<1@brevo>" }, { status: 201 });

async function failure(promise: Promise<void>): Promise<Error> {
  return promise.then(
    () => {
      throw new Error("expected send to fail");
    },
    (err: Error) => err,
  );
}

// Everything a careless log line could print about an error.
function everythingIn(err: Error): string {
  return [err.message, err.stack, String(err.cause), JSON.stringify(err)].join("\n");
}

describe("Brevo sender", () => {
  it("posts the email to Brevo's API, as text and as HTML", async () => {
    const { sender, calls } = brevoWith(created);

    await sender.send(email);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.brevo.com/v3/smtp/email");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.headers).toMatchObject({ "api-key": API_KEY, "Content-Type": "application/json" });
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      sender: { email: "events@site.dev", name: "Event booking" },
      to: [{ email: "ada@site.dev" }],
      subject: "Hello",
      textContent: "Hi <Ada>,\nhttps://site.dev/x",
      htmlContent: 'Hi &lt;Ada&gt;,<br>\n<a href="https://site.dev/x">https://site.dev/x</a>',
    });
  });

  it("keeps the subject on one line, so a title can't add header lines", async () => {
    const { sender, calls } = brevoWith(created);

    await sender.send({ ...email, subject: "Cancelled: Party\r\nBcc: victim@site.dev" });

    expect(JSON.parse(String(calls[0]?.init.body)).subject).toBe("Cancelled: Party Bcc: victim@site.dev");
  });

  it("fails on any answer but 201, naming only the status", async () => {
    const { sender } = brevoWith(async () =>
      Response.json({ code: "unauthorized", message: `bad key ${API_KEY} for ada@site.dev` }, { status: 401 }),
    );

    const err = await failure(sender.send(email));

    expect(err.message).toBe("Email not sent: Brevo answered 401");
    expect(everythingIn(err)).not.toMatch(/xkeysib|ada@|Ada/);
  });

  it("fails without leaking anything when Brevo can't be reached", async () => {
    // fetch really does this: a bad header value is quoted in the error.
    const { sender } = brevoWith(async () => {
      throw new TypeError(`"${API_KEY}" is an invalid header value`);
    });

    const err = await failure(sender.send(email));

    expect(err.message).toBe("Email not sent: could not reach Brevo (TypeError)");
    expect(everythingIn(err)).not.toMatch(/xkeysib|ada@|Ada/);
  });

  it("gives up when Brevo doesn't answer in time", async () => {
    // Never answers; only rejects when the request is aborted, as fetch does.
    const { sender } = brevoWith(
      (init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
      20,
    );

    const err = await failure(sender.send(email));

    expect(err.message).toBe("Email not sent: could not reach Brevo (TimeoutError)");
  });

  // The demo users live at example.com. Mail there bounces, and bounces hurt
  // the reputation of our sender address.
  it.each([
    "demo@example.com",
    "Demo@EXAMPLE.org",
    "a@mail.example.net",
    "a@shop.example",
    "a@b.test",
    "a@b.invalid",
    "a@b.localhost",
    "a@localhost",
  ])("never sends to the reserved address %s", async (to) => {
    const { sender, calls } = brevoWith(created);

    await sender.send({ ...email, to });

    expect(calls).toHaveLength(0);
  });

  it.each(["a@notexample.com", "a@example.com.site.dev", "a@contest.dev", "example.com@site.dev"])(
    "still sends to %s, which only looks reserved",
    async (to) => {
      const { sender, calls } = brevoWith(created);

      await sender.send({ ...email, to });

      expect(calls).toHaveLength(1);
    },
  );
});
