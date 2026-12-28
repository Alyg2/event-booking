import { useState, type FormEvent } from "react";
import { requestPasswordReset } from "../auth";
import { Link } from "../Link";

export function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  // The address the last request was for; null = nothing sent yet.
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setSentTo(null);
    const result = await requestPasswordReset(email);
    setBusy(false);
    if (result.ok) setSentTo(email);
    else setError(result.message);
  }

  return (
    <section className="auth-page auth-page-narrow">
      <div className="page-heading">
        <h1>Forgot your password?</h1>
        <p className="muted">Enter your email address, and we'll send you a link to choose a new one.</p>
      </div>
      <form onSubmit={(event) => void handleSubmit(event)}>
        <label>
          Email
          <input type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        {error && <p role="alert">{error}</p>}
        {/* "If": we don't tell a stranger which addresses have an account. */}
        {sentTo && (
          <p role="status">
            If {sentTo} has an account, a link is on its way. It works for 30 minutes. Nothing after a few minutes? Look
            in your spam folder.
          </p>
        )}
        <button type="submit" className="button-primary" disabled={busy}>
          Email me a link
        </button>
        <p>
          <Link to="/login">Back to log in</Link>
        </p>
      </form>
    </section>
  );
}
