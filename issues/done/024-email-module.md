## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

A small email module the next features use: one interface, `send({ to, subject, text })`, with three implementations.

- **Brevo**, over its HTTPS API with plain `fetch` (no new dependency). `POST https://api.brevo.com/v3/smtp/email`, header `api-key`, JSON `{ sender: { email, name }, to: [{ email }], subject, htmlContent, textContent }`, success 201. Why Brevo: 300 emails a day free, and one sender address can be verified by a code, with no domain. Why HTTPS and not SMTP: Render's free servers block the SMTP ports.
- **Folder** (development and end-to-end tests): writes each email as a file in `EMAIL_FILE_DIR`. Not the console: links contain tokens, and we never log tokens.
- **Disabled**: nothing configured. The app starts and works, warns once at startup, and doesn't send.

Tests use an in-memory fake sender passed to `createApp`.

## Decisions

- Configuration: `BREVO_API_KEY`, `EMAIL_FROM`, `EMAIL_FILE_DIR`, `APP_URL`. All optional, but validated together: a Brevo key without `EMAIL_FROM`, or any sender without `APP_URL`, stops startup with a clear message. Links are built from `APP_URL`, never from the request's `Host` header, which an attacker controls.
- Never send to reserved domains (`example.com`, `example.org`, `example.net`, `.example`, `.test`, `.invalid`, `.localhost`): the demo users live there, and bounces would damage the sender's reputation. The Brevo sender enforces this (the folder sender must still accept them, because the end-to-end tests use them).
- Plain text is the source; the HTML part is generated from it, escaped, with links clickable. User text (names, titles) can never become markup, and never add header lines (subjects are one line).
- A request to Brevo has a timeout. Failures throw an error that never contains the API key, the recipient or the body, and callers decide what to do.

## Acceptance criteria

- [x] Sender interface with Brevo, folder, disabled and in-memory fake implementations, tested (Brevo with a fake `fetch`: request shape, non-201, timeout, reserved domains, nothing secret in errors or logs)
- [x] Config validation tested; `.env.example` updated; dev emails folder git-ignored
- [x] Wired through `index.ts` / `createApp`, test helper and `e2e/server.mts` (folder sender)
- [x] `docs/todo-for-aly.md`: exact numbered steps: Brevo sign-up, verify the sender with the code, create the API key, turn off unknown-IP blocking (Settings → Security → Authorized IPs; Render's outgoing address isn't fixed), which variables to add **in Render** (not GitHub), how to check it works, what to expect (Brevo may replace a gmail/hotmail From address with one of its own, and mail may land in spam; only owning a domain fixes that)
- [x] `docs/design.md`: the choice, and what a real product would do

## Blocked by

None.

## User stories addressed

None alone; enables 025, 026 and 028.

## Notes

- Code in `api/src/email/`: `sender.ts` (interface), `brevo.ts`, `html.ts`,
  `folder.ts`, `create.ts` (picks one at startup). Fake: `api/src/testing/email.ts`,
  reachable as `emails` from `useTestApp()`, reset before each test.
- `createApp` takes `emailSender` and `appUrl`. No route uses them yet; 025 does.
- Only links to our own site (`APP_URL`) become clickable in the HTML part.
  "Links clickable" for every address would let an event title put a stranger's
  link in our email.
- `BREVO_API_KEY` together with `EMAIL_FILE_DIR` is refused at startup.
- `e2e/emails.ts`: `latestEmailTo(address)` for 025, 026 and 028.
- Never tested against the real Brevo: that needs Aly's account
  (`docs/todo-for-aly.md`, 024, steps 7 to 9).
