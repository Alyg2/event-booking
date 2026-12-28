import { useState, type FormEvent } from "react";
import type { ApiResult } from "../api";
import { changeName, changePassword, deleteAccount, type User } from "../auth";
import { Link } from "../Link";
import { NewPasswordField } from "../NewPasswordField";

type Handlers = { onChanged: (user: User) => void; onDeleted: () => void };
type Props = Handlers & { user: User | null; sessionChecked: boolean };

// /account: change your name, change your password, delete your account.
export function AccountPage({ user, sessionChecked, onChanged, onDeleted }: Props) {
  if (!sessionChecked) return <p className="loading">Loading…</p>;
  return (
    <section className="auth-page auth-page-narrow">
      <div className="page-heading">
        <h1>Your account</h1>
        {user && <p className="muted account-email">{user.email}</p>}
      </div>
      {!user && (
        <p className="empty-state">
          <span>
            <Link to="/login">Log in</Link> to see your account.
          </span>
        </p>
      )}
      {/* The server refuses these changes for the demo account (403), so don't
          offer forms that can only fail. */}
      {user?.isDemo && (
        <div className="empty-state">
          <p className="empty-state-title">This is the shared demo account</p>
          <p>Everyone can use it, so its name and password can't be changed, and it can't be deleted.</p>
          <p className="muted">Want to try those? Log out and sign up for an account of your own.</p>
        </div>
      )}
      {user && !user.isDemo && (
        <div className="account-forms">
          <NameForm user={user} onChanged={onChanged} />
          <PasswordForm />
          <DeleteForm onDeleted={onDeleted} />
        </div>
      )}
    </section>
  );
}

// Shared by the three forms: send, then say how it went.
function useSubmit<T>(send: () => Promise<ApiResult<T>>, onSuccess: (data: T) => void) {
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setDone(false);
    const result = await send();
    setBusy(false);
    if (result.ok) {
      setDone(true);
      onSuccess(result.data);
    } else setError(result.message);
  }

  return { error, done, busy, submit };
}

function NameForm({ user, onChanged }: { user: User; onChanged: (user: User) => void }) {
  const [displayName, setDisplayName] = useState(user.displayName);
  const { error, done, busy, submit } = useSubmit(
    () => changeName(displayName),
    (changed) => {
      // As the server keeps it, without spaces around it.
      setDisplayName(changed.displayName);
      onChanged(changed);
    },
  );

  return (
    <form onSubmit={(event) => void submit(event)}>
      <h2>Name</h2>
      <label>
        Display name
        <input required maxLength={50} value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
      </label>
      <p className="muted">Everyone sees it on your events. Organizers see it when you book.</p>
      {error && <p role="alert">{error}</p>}
      {done && <p role="status">Your name is changed.</p>}
      <button type="submit" className="button-primary" disabled={busy}>
        Save name
      </button>
    </form>
  );
}

function PasswordForm() {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const { error, done, busy, submit } = useSubmit(
    () => changePassword({ currentPassword, newPassword }),
    () => {
      setCurrentPassword("");
      setNewPassword("");
    },
  );

  return (
    <form onSubmit={(event) => void submit(event)}>
      <h2>Password</h2>
      <CurrentPassword label="Current password" value={currentPassword} onChange={setCurrentPassword} />
      <NewPasswordField label="New password" value={newPassword} onChange={setNewPassword} />
      {error && <p role="alert">{error}</p>}
      {done && (
        <p role="status">
          Your password is changed. You stay logged in here. Your other devices are being logged out, which can take up
          to 15 minutes.
        </p>
      )}
      <button type="submit" className="button-primary" disabled={busy}>
        Change password
      </button>
    </form>
  );
}

function DeleteForm({ onDeleted }: { onDeleted: () => void }) {
  const [password, setPassword] = useState("");
  const { error, busy, submit } = useSubmit(() => deleteAccount(password), onDeleted);

  return (
    <form onSubmit={(event) => void submit(event)}>
      <h2>Delete account</h2>
      <div>
        <p>This can't be undone. When you delete your account:</p>
        <ul>
          <li>Your upcoming events are cancelled, and the people who booked them get an email.</li>
          <li>Your upcoming bookings are cancelled, and the seats become free.</li>
          <li>Your past events and bookings stay, without your name and email: they show "Deleted user".</li>
          <li>Your name, email address and password are erased. You can sign up again with the same address.</li>
        </ul>
      </div>
      <CurrentPassword label="Your password, to confirm" value={password} onChange={setPassword} />
      {error && <p role="alert">{error}</p>}
      <button type="submit" className="button-danger" disabled={busy}>
        {busy ? "Deleting…" : "Delete my account"}
      </button>
    </form>
  );
}

function CurrentPassword({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return (
    <label>
      {label}
      <input
        type="password"
        autoComplete="current-password"
        required
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}
