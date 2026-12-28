import type { Email, EmailSender } from "../email/sender.js";

export type FakeEmailSender = EmailSender & {
  // Everything sent so far, oldest first.
  sent: Email[];
  // Make every send fail with this error, until failWith(null).
  failWith(error: Error | null): void;
  reset(): void;
};

// Keeps emails in memory instead of sending them, so a test can read them
// (e.g. to follow the link inside).
export function createFakeEmailSender(): FakeEmailSender {
  const sent: Email[] = [];
  let failure: Error | null = null;

  return {
    sent,
    async send(email) {
      if (failure) throw failure;
      sent.push(email);
    },
    failWith(error) {
      failure = error;
    },
    reset() {
      sent.length = 0;
      failure = null;
    },
  };
}
