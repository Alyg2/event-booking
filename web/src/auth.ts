import { apiRequest, refreshAccessToken, setAccessToken, type ApiResult } from "./api";

export type User = {
  id: number;
  email: string;
  displayName: string;
  emailVerified: boolean;
  // The published demo account: it can't be changed or deleted.
  isDemo: boolean;
  createdAt: string;
};

type AuthResponse = { user: User; accessToken: string };

// On success, keep the token (in memory, see api.ts) and hand back the user.
async function authenticate(
  path: string,
  body: unknown,
  fetchFn: typeof fetch | undefined,
): Promise<ApiResult<User>> {
  const result = await apiRequest<AuthResponse>(path, { method: "POST", body, fetchFn });
  if (!result.ok) return result;
  setAccessToken(result.data.accessToken);
  return { ok: true, status: result.status, data: result.data.user };
}

export function signUp(
  input: { email: string; password: string; displayName: string },
  fetchFn?: typeof fetch,
): Promise<ApiResult<User>> {
  return authenticate("/v1/auth/signup", input, fetchFn);
}

export function logIn(input: { email: string; password: string }, fetchFn?: typeof fetch): Promise<ApiResult<User>> {
  return authenticate("/v1/auth/login", input, fetchFn);
}

// On page load: the access token was in memory and is gone, but the HttpOnly
// refresh cookie survives a reload. Trade it for a new access token, then ask
// who we are. null = not logged in.
export async function restoreSession(fetchFn?: typeof fetch): Promise<User | null> {
  if (!(await refreshAccessToken(fetchFn))) return null;
  const me = await fetchMe(fetchFn);
  return me.ok ? me.data : null;
}

// The logged-in user, as the server knows them now.
export function fetchMe(fetchFn?: typeof fetch): Promise<ApiResult<User>> {
  return apiRequest("/v1/me", { fetchFn });
}

// Ask for a reset link. The answer is the same whether or not the address has
// an account.
export function requestPasswordReset(email: string, fetchFn?: typeof fetch): Promise<ApiResult<unknown>> {
  return apiRequest("/v1/auth/forgot-password", { method: "POST", body: { email }, fetchFn });
}

// `token` comes from the link in the email.
export function resetPassword(
  input: { token: string; password: string },
  fetchFn?: typeof fetch,
): Promise<ApiResult<unknown>> {
  return apiRequest("/v1/auth/reset-password", { method: "POST", body: input, fetchFn });
}

// Confirm an email address. `token` comes from the link in the email; you
// don't have to be logged in.
export function verifyEmail(token: string, fetchFn?: typeof fetch): Promise<ApiResult<unknown>> {
  return apiRequest("/v1/auth/verify-email", { method: "POST", body: { token }, fetchFn });
}

// Ask for a new confirmation link for the logged-in user.
export function resendVerification(fetchFn?: typeof fetch): Promise<ApiResult<unknown>> {
  return apiRequest("/v1/auth/resend-verification", { method: "POST", fetchFn });
}

export function changeName(displayName: string, fetchFn?: typeof fetch): Promise<ApiResult<User>> {
  return apiRequest("/v1/me", { method: "PATCH", body: { displayName }, fetchFn });
}

// Ends your sessions on other devices; this one goes on.
export function changePassword(
  input: { currentPassword: string; newPassword: string },
  fetchFn?: typeof fetch,
): Promise<ApiResult<unknown>> {
  return apiRequest("/v1/auth/change-password", { method: "POST", body: input, fetchFn });
}

// The server ends the session and clears the cookie; the access token is ours
// to forget.
export async function deleteAccount(password: string, fetchFn?: typeof fetch): Promise<ApiResult<unknown>> {
  const result = await apiRequest("/v1/me/delete", { method: "POST", body: { password }, fetchFn });
  if (result.ok) setAccessToken(null);
  return result;
}

// Forget the access token first, whatever happens next: the user asked to be
// logged out here. Then the server revokes the refresh token and clears the
// cookie. If that fails (ok: false) the HttpOnly cookie is still there and
// page JavaScript can't delete it, so a reload would log the user back in:
// the caller must say so.
export function logOut(fetchFn?: typeof fetch): Promise<ApiResult<unknown>> {
  setAccessToken(null);
  return apiRequest("/v1/auth/logout", { method: "POST", fetchFn });
}
