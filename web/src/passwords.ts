export type PasswordHint = { level: "weak" | "okay" | "good"; text: string };

// A hint while typing a new password. Length matters most (NIST SP 800-63B),
// so that is what it measures; there are no "add a symbol" rules. Only a
// hint: the API decides, and it also refuses the most common passwords.
export function passwordHint(password: string): PasswordHint {
  const missing = 8 - password.length;
  if (missing > 0) {
    return { level: "weak", text: `Too short: ${missing} more character${missing === 1 ? "" : "s"} needed.` };
  }
  // The API's limit is 72 bytes, not characters: "é" is 2 bytes, "😀" is 4.
  if (new TextEncoder().encode(password).length > 72) {
    return { level: "weak", text: "Too long: please use a shorter one." };
  }
  if (new Set(password).size < 4) return { level: "weak", text: "Weak: the same few characters repeat." };
  if (password.length < 14) return { level: "okay", text: "Okay. Longer is stronger: try a few unrelated words." };
  return { level: "good", text: "Good length. Don't reuse it on other sites." };
}
