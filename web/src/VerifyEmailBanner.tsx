import { useState } from "react";
import { resendVerification } from "./auth";

// On every page while your address isn't confirmed yet.
export function VerifyEmailBanner({ email }: { email: string }) {
  return (
    <section className="verify-banner" aria-label="Confirm your email address">
      <p>
        <strong>Confirm your email address to create events.</strong> Open the link we emailed to {email}. Until then we
        also can't email you when an event you booked changes.
      </p>
      <ResendVerification email={email} />
    </section>
  );
}

export function ResendVerification({ email }: { email: string }) {
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function handleClick() {
    setBusy(true);
    setSent(false);
    setError(null);
    const result = await resendVerification();
    setBusy(false);
    if (result.ok) setSent(true);
    else setError(result.message);
  }

  return (
    <>
      <button type="button" onClick={() => void handleClick()} disabled={busy}>
        Resend email
      </button>
      {sent && (
        <p role="status">
          A new link is on its way to {email}. Only the newest one works. Nothing after a few minutes? Look in your spam
          folder.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
    </>
  );
}
