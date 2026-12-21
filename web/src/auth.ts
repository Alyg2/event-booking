import { apiRequest, setAccessToken, type ApiResult } from "./api";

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
