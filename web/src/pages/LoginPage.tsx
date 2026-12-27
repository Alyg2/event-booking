import { useState, type FormEvent } from "react";
import type { ApiResult } from "../api";
import { logIn, signUp, type User } from "../auth";

type Props = { onLoggedIn: (user: User) => void };

// Two forms on one screen: log in, or create an account.
export function LoginPage({ onLoggedIn }: Props) {
  return (
    <section className="auth-forms">
      <LogInForm onLoggedIn={onLoggedIn} />
      <SignUpForm onLoggedIn={onLoggedIn} />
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
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <button type="submit" className="button-primary" disabled={busy}>
        Create account
      </button>
    </form>
  );
}
