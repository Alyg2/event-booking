import { passwordHint } from "./passwords";

// Where you choose a password (sign-up, reset), with the hint while typing.
type Props = { label: string; value: string; onChange: (value: string) => void };

export function NewPasswordField({ label, value, onChange }: Props) {
  const hint = passwordHint(value);
  return (
    <>
      <label>
        {label} <span className="muted">(8 or more characters)</span>
        <input
          type="password"
          autoComplete="new-password"
          required
          minLength={8}
          aria-describedby="password-hint"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      </label>
      {/* Always there, so a screen reader notices when its text changes. */}
      <p id="password-hint" className={`password-hint password-hint-${hint.level}`} aria-live="polite">
        {value === "" ? "Tip: a few unrelated words are strong and easy to remember." : hint.text}
      </p>
    </>
  );
}
