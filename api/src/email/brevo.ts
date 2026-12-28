import { textToHtml } from "./html.js";
import { oneLine, type EmailSender } from "./sender.js";

const BREVO_URL = "https://api.brevo.com/v3/smtp/email";

// Domains reserved for examples and tests (RFC 2606): nobody can have a
// mailbox there. Our demo users do "live" at example.com. Mail to them would
// bounce, and many bounces get a sender treated as a spammer.
const RESERVED_DOMAINS = ["example.com", "example.org", "example.net", "example", "test", "invalid", "localhost"];

function isReserved(address: string): boolean {
  const domain = address.slice(address.lastIndexOf("@") + 1).toLowerCase();
  // The dot makes "mail.example.com" match but not "notexample.com".
  return RESERVED_DOMAINS.some((reserved) => domain === reserved || domain.endsWith(`.${reserved}`));
}

type BrevoOptions = {
  apiKey: string;
  // The address verified as a sender in Brevo.
  from: string;
  appUrl: string;
  // Tests pass their own fetch, so they never contact Brevo.
  fetch?: typeof fetch;
  timeoutMs?: number;
};

// Sends through Brevo's HTTPS API. Not SMTP: Render's free servers block the
// SMTP ports.
//
// Errors say only what went wrong, never the API key, the address or the text
// (which may hold a reset link): callers log them. So neither Brevo's answer
// nor the original error is passed on; both can quote what we sent.
export function createBrevoSender({
  apiKey,
  from,
  appUrl,
  fetch: fetchFn = fetch,
  timeoutMs = 10_000,
}: BrevoOptions): EmailSender {
  return {
    async send({ to, subject, text }) {
      if (isReserved(to)) return;

      let response: Response;
      try {
        response = await fetchFn(BREVO_URL, {
          method: "POST",
          headers: { "api-key": apiKey, "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            sender: { email: from, name: "Event booking" },
            to: [{ email: to }],
            subject: oneLine(subject),
            textContent: text,
            htmlContent: textToHtml(text, appUrl),
          }),
          // Without this, a server that never answers keeps us waiting for minutes.
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        // The kind of error only, e.g. TimeoutError.
        throw new Error(`Email not sent: could not reach Brevo (${err instanceof Error ? err.name : "unknown error"})`);
      }

      // We only need the status. Dropping the body frees the connection.
      response.body?.cancel().catch(() => {});
      if (response.status !== 201) throw new Error(`Email not sent: Brevo answered ${response.status}`);
    },
  };
}
