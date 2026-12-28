import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { resetPassword } from "../auth";
import { Link } from "../Link";
import { NewPasswordField } from "../NewPasswordField";

// The link in the email is /reset-password#<token>.
const tokenInUrl = () => window.location.hash.slice(1);

export function ResetPasswordPage({ onReset }: { onReset: () => void }) {
  const [token, setToken] = useState(tokenInUrl);

  useEffect(() => {
    function takeToken() {
      const found = tokenInUrl();
      if (!found) return;
      setToken(found);
      // Take it out of the address bar and this tab's history, where someone
      // else could read or copy it. The page remembers it.
      window.history.replaceState(null, "", window.location.pathname);
    }
    takeToken();
    // Another link opened in this tab only changes the part after the "#":
    // no page load, just this event.
    window.addEventListener("hashchange", takeToken);
    return () => window.removeEventListener("hashchange", takeToken);
  }, []);

  if (!token) {
    return (
      <NewLinkNeeded title="Open the link from your email">
        <p className="muted">This page needs the link we emailed you. Open it again, or get a new one.</p>
      </NewLinkNeeded>
    );
  }
  // key: a different token starts with a fresh form.
  return <ResetForm key={token} token={token} onReset={onReset} />;
}

function ResetForm({ token, onReset }: { token: string; onReset: () => void }) {
  const [password, setPassword] = useState("");
  const [outcome, setOutcome] = useState<"changed" | "badLink" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const result = await resetPassword({ token, password });
    setBusy(false);
    if (result.ok) {
      setOutcome("changed");
      onReset();
    } else if (result.code === "INVALID_RESET_TOKEN") setOutcome("badLink");
    else setError(result.message);
  }

  if (outcome === "changed") {
    return (
      <section className="empty-state">
        <h1>Your password is changed</h1>
        <p role="status">For your safety, every device is being logged out. That can take up to 15 minutes.</p>
        <p>
          <Link to="/login">Log in</Link> with your new password.
        </p>
      </section>
    );
  }
  if (outcome === "badLink") {
    return (
      <NewLinkNeeded title="This link doesn't work any more">
        <p role="alert">A link works once, for 30 minutes, and only the newest one counts.</p>
      </NewLinkNeeded>
    );
  }
  return (
    <section className="auth-page auth-page-narrow">
      <div className="page-heading">
        <h1>Choose a new password</h1>
        <p className="muted">This also logs you out on every device.</p>
      </div>
      <form onSubmit={(event) => void handleSubmit(event)}>
        <NewPasswordField label="New password" value={password} onChange={setPassword} />
        {error && <p role="alert">{error}</p>}
        <button type="submit" className="button-primary" disabled={busy}>
          Change password
        </button>
      </form>
    </section>
  );
}

function NewLinkNeeded({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="empty-state">
      <h1>{title}</h1>
      {children}
      <p>
        <Link to="/forgot-password">Get a new link</Link>
      </p>
    </section>
  );
}
