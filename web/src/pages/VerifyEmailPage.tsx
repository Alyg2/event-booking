import { useState } from "react";
import { verifyEmail, type User } from "../auth";
import { Link } from "../Link";
import { useLinkToken } from "../useLinkToken";
import { ResendVerification } from "../VerifyEmailBanner";

type Props = { user: User | null; sessionChecked: boolean; onVerified: () => void };

// /verify-email#<token>, from the email sent at sign-up. Works logged out too.
export function VerifyEmailPage(props: Props) {
  const token = useLinkToken();
  // What to offer depends on whether someone is logged in here.
  if (!props.sessionChecked) return <p className="loading">Loading…</p>;
  if (!token) {
    return (
      <section className="empty-state">
        <h1>Open the link from your email</h1>
        <p className="muted">This page needs the link we emailed you.</p>
        <NextStep user={props.user} />
      </section>
    );
  }
  // key: a different token starts afresh.
  return <Confirm key={token} token={token} {...props} />;
}

function Confirm({ token, user, onVerified }: Props & { token: string }) {
  const [outcome, setOutcome] = useState<"confirmed" | "badLink" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function handleClick() {
    setBusy(true);
    setError(null);
    const result = await verifyEmail(token);
    setBusy(false);
    if (result.ok) {
      setOutcome("confirmed");
      onVerified();
    } else if (result.code === "INVALID_VERIFICATION_TOKEN") setOutcome("badLink");
    else setError(result.message);
  }

  if (outcome === "confirmed") {
    return (
      <section className="empty-state">
        <h1>Your email address is confirmed</h1>
        <p role="status">Thank you! You can create events now.</p>
        <p>
          {user ? <Link to="/my-events">Create an event</Link> : <Link to="/login">Log in</Link>}
        </p>
      </section>
    );
  }
  if (outcome === "badLink") {
    return (
      <section className="empty-state">
        <h1>This link doesn't work any more</h1>
        <p className="muted">A link works once, for 24 hours, and only the newest one counts.</p>
        <NextStep user={user} />
      </section>
    );
  }
  // A button, not on load: mail scanners open the links in emails to check
  // them, and that would use the token up before you see it.
  return (
    <section className="empty-state">
      <h1>Confirm your email address</h1>
      <p className="muted">One click and you can create events.</p>
      {error && <p role="alert">{error}</p>}
      <button type="button" className="button-primary" onClick={() => void handleClick()} disabled={busy}>
        Confirm my email address
      </button>
    </section>
  );
}

// Without a working link.
function NextStep({ user }: { user: User | null }) {
  if (!user) {
    return (
      <p>
        <Link to="/login">Log in</Link> to get a new link, if your address isn't confirmed yet.
      </p>
    );
  }
  if (user.emailVerified) return <p>Your email address, {user.email}, is already confirmed. Nothing left to do.</p>;
  return <ResendVerification email={user.email} />;
}
