import { apiRequest, refreshAccessToken, setAccessToken, type ApiResult } from "./api";

export type User = { id: number; email: string; displayName: string; createdAt: string };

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
  const me = await apiRequest<User>("/v1/me", { fetchFn });
  return me.ok ? me.data : null;
}

// The server revokes the refresh token and clears the cookie. Forget the
// access token whatever happens: the user asked to be logged out here.
export async function logOut(fetchFn?: typeof fetch): Promise<void> {
  await apiRequest("/v1/auth/logout", { method: "POST", fetchFn });
  setAccessToken(null);
}
