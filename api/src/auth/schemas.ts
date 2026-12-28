import { z } from "zod";
import { isCommonPassword } from "./common-passwords.js";

// bcrypt only looks at the first 72 bytes of a password and silently ignores
// the rest. We reject longer passwords instead of letting two different
// passwords that share their first 72 bytes count as the same one.
// Bytes, not characters: "é" is 2 bytes in UTF-8 and "😀" is 4.
const BCRYPT_MAX_BYTES = 72;
const fitsBcrypt = (value: string) => Buffer.byteLength(value, "utf8") <= BCRYPT_MAX_BYTES;
const tooLong = `Must be at most ${BCRYPT_MAX_BYTES} characters (accented letters and emoji count as more than one)`;
const tooCommon =
  "Must be less common: this one is on the lists attackers try first. Try a few unrelated words";
const emailTooLong = "Must be at most 254 characters";

// Trim and lowercase first, then check the format.
const normalisedEmail = z.string().trim().toLowerCase();

const emailAddress = normalisedEmail.pipe(
  z.email("Must be a valid address, like name@example.com").max(254, emailTooLong),
);

// The rules for choosing a password, at sign-up and at a reset.
const newPassword = z
  .string()
  .min(8, "Must be at least 8 characters")
  .refine(fitsBcrypt, tooLong)
  .refine((value) => !isCommonPassword(value), tooCommon);

const displayName = z.string().trim().min(1, "Required").max(50, "Must be at most 50 characters");

export const signupSchema = z.object({ email: emailAddress, password: newPassword, displayName });

// The password you have now. The rules for choosing one don't matter here: a
// wrong password is simply wrong.
const currentPassword = z.string().min(1, "Required").refine(fitsBcrypt, tooLong);

// No email format check on login: a malformed email just fails like any
// unknown email, with the one generic INVALID_CREDENTIALS.
export const loginSchema = z.object({
  email: normalisedEmail.min(1, "Required").max(254, emailTooLong),
  password: currentPassword,
});

export const forgotPasswordSchema = z.object({ email: emailAddress });

export const resetPasswordSchema = z.object({ token: z.string().min(1, "Required"), password: newPassword });

export const verifyEmailSchema = z.object({ token: z.string().min(1, "Required") });

export const changeNameSchema = z.object({ displayName });

export const changePasswordSchema = z
  .object({ currentPassword, newPassword })
  .refine((body) => body.newPassword !== body.currentPassword, {
    path: ["newPassword"],
    message: "Must be different from the current one",
  });

export const deleteAccountSchema = z.object({ password: currentPassword });

export type SignupInput = z.infer<typeof signupSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;
export type ChangeNameInput = z.infer<typeof changeNameSchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
export type DeleteAccountInput = z.infer<typeof deleteAccountSchema>;
