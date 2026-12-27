import { useState, type FormEvent } from "react";
import type { ApiResult } from "../api";
import { logIn, signUp, type User } from "../auth";
import { Link } from "../Link";
import { passwordHint } from "../passwords";

type Props = { onLoggedIn: (user: User) => void };

// Two forms on one screen: log in, or create an account.
export function LoginPage({ user, sessionChecked, onLoggedIn }: Props & { user: User | null; sessionChecked: boolean }) {
  if (!sessionChecked) return <p className="loading">Loading…</p>;
  if (user) {
    return (
      <section className="empty-state">
        <h1>You're already logged in</h1>
        <p>
          <Link to="/">Browse events</Link>
        </p>
      </section>
    );
  }
  return (
    <section className="auth-page">
      <div className="page-heading">
        <h1>Welcome</h1>
        <p className="muted">Log in, or create an account to book seats and host your own events.</p>
      </div>
      <div className="auth-forms">
        <LogInForm onLoggedIn={onLoggedIn} />
        <SignUpForm onLoggedIn={onLoggedIn} />
      </div>
    </section>
  );
}

// Shared by both forms: send, show the API's message on failure.
function useSubmit(onLoggedIn: (user: User) => void) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent, send: () => Promise<ApiResult<User>>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const result = await send();
    setBusy(false);
    if (result.ok) onLoggedIn(result.data);
    else setError(result.message);
  }

  return { error, busy, submit };
}

function LogInForm({ onLoggedIn }: Props) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const { error, busy, submit } = useSubmit(onLoggedIn);

  return (
    <form onSubmit={(event) => submit(event, () => logIn({ email, password }))}>
      <h2>Log in</h2>
      <label>
        Email
        <input type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
      </label>
      <label>
        Password
        <input
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <button type="submit" className="button-primary" disabled={busy}>
        Log in
      </button>
    </form>
  );
}

function SignUpForm({ onLoggedIn }: Props) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const { error, busy, submit } = useSubmit(onLoggedIn);
  const hint = passwordHint(password);

  return (
    <form onSubmit={(event) => submit(event, () => signUp({ email, password, displayName }))}>
      <h2>Sign up</h2>
      <label>
        Display name
        <input required maxLength={50} value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
      </label>
      <label>
        Email
        <input type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
      </label>
      <label>
        Password <span className="muted">(8 or more characters)</span>
        <input
          type="password"
          autoComplete="new-password"
          required
          minLength={8}
          aria-describedby="password-hint"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      {/* Always there, so a screen reader notices when its text changes. */}
      <p id="password-hint" className={`password-hint password-hint-${hint.level}`} aria-live="polite">
        {password === "" ? "Tip: a few unrelated words are strong and easy to remember." : hint.text}
      </p>
      {error && <p role="alert">{error}</p>}
      <button type="submit" className="button-primary" disabled={busy}>
        Create account
      </button>
    </form>
  );
}
