export type Email = {
  to: string;
  subject: string;
  // Plain text. Put each link on its own, with spaces or line breaks around it.
  text: string;
};

// The one thing the rest of the app knows about email. send() resolves when
// the email was handed over (or skipped on purpose: email off, or a reserved
// address) and throws when it failed. The caller decides what to do then:
// retry, log, or ignore.
export type EmailSender = {
  send(email: Email): Promise<void>;
};

// A subject is one line by definition. A line break typed into an event title
// could otherwise add a header of its own (e.g. "Bcc: ...") to the email.
export function oneLine(subject: string): string {
  return subject.replace(/[\s\p{Cc}]+/gu, " ").trim();
}
