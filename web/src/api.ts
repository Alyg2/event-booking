import { CANNOT_REACH_SERVER, friendlyMessage } from "./messages";

// The one way the web app talks to the API. It sends JSON, attaches the
// access token, and turns every outcome into a value instead of throwing.

// The access token lives in this variable only: never localStorage or a
// cookie readable by JavaScript. Any script on the page (e.g. injected by an
// XSS bug) can read localStorage, and it survives forever; a variable
// disappears when the tab closes. A page reload forgets it; the app gets a
// new one from the refresh cookie (see refreshAccessToken).
let accessToken: string | null = null;

export function setAccessToken(token: string | null): void {
  accessToken = token;
}

export function getAccessToken(): string | null {
  return accessToken;
}

// Under /v1/auth, but with an access token like the rest of the API.
const AUTH_PATHS_WITH_ACCESS_TOKEN = ["/v1/auth/resend-verification", "/v1/auth/change-password"];

export type ApiResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; code: string; message: string };

type RequestOptions = {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  body?: unknown;
  // Extra request headers, e.g. Idempotency-Key. Sent again unchanged if the
  // request is retried after a token refresh.
  headers?: Record<string, string>;
  // A parameter so tests can pass a fake fetch.
  fetchFn?: typeof fetch;
};

// Every API error looks like { error: { code, message } }.
function apiError(body: unknown): { code: string; message: string } | undefined {
  if (typeof body !== "object" || body === null || !("error" in body)) return undefined;
  const { error } = body;
  if (typeof error !== "object" || error === null || !("code" in error) || !("message" in error)) return undefined;
  const { code, message } = error;
  return typeof code === "string" && typeof message === "string" ? { code, message } : undefined;
}

// Who wants to know that the session is over (App: it then shows the
// visitor as logged out). Returns a function that stops listening.
const sessionEndedListeners = new Set<() => void>();

export function onSessionEnded(listener: () => void): () => void {
  sessionEndedListeners.add(listener);
  return () => {
    sessionEndedListeners.delete(listener);
  };
}

// The refresh currently in progress, if any. Shared, so that when several
// requests get a 401 at once (e.g. the page loads three things just after
// the access token expired) they all wait for one refresh instead of each
// starting their own. That's "single-flight".
let refreshInFlight: Promise<boolean> | null = null;

// Swap the HttpOnly refresh cookie for a new access token. true = we have a
// fresh token now. The browser attaches the cookie itself (same origin); the
// page never sees it.
export function refreshAccessToken(fetchFn: typeof fetch = fetch): Promise<boolean> {
  refreshInFlight ??= (async () => {
    try {
      const res = await fetchFn("/v1/auth/refresh", { method: "POST", credentials: "same-origin" });
      const body: unknown = await res.json().catch(() => undefined);
      const token =
        res.ok && typeof body === "object" && body !== null && "accessToken" in body ? body.accessToken : null;
      if (typeof token === "string") {
        accessToken = token;
        return true;
      }
      // Refused: the session is over (logged out, expired or revoked). Any
      // other failure (429, 5xx) says nothing about it: keep what we have.
      if (res.status === 401) accessToken = null;
      return false;
    } catch {
      // Network trouble says nothing about the session: keep what we have.
      return false;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

// One fetch with the current token. null = network error.
async function send(
  path: string,
  method: string,
  body: unknown,
  extraHeaders: Record<string, string>,
  fetchFn: typeof fetch,
): Promise<Response | null> {
  const headers = new Headers(extraHeaders);
  if (body !== undefined) headers.set("Content-Type", "application/json");
  if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
  try {
    return await fetchFn(path, {
      method,
      headers,
      credentials: "same-origin",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    return null;
  }
}

// The text to show for a 429 RATE_LIMITED, from its Retry-After header.
// Our API always sends whole seconds ("Retry-After: 42"). The standard also
// allows an HTTP date; we don't send one, so anything that isn't a positive
// whole number of seconds gets the vague message instead of a wrong number.
export function rateLimitMessage(retryAfter: string | null): string {
  const seconds = retryAfter !== null && /^\d+$/.test(retryAfter) ? Number(retryAfter) : 0;
  if (seconds <= 0) return "Too many requests, try again in a moment.";
  if (seconds === 1) return "Too many requests, try again in 1 second.";
  if (seconds <= 60) return `Too many requests, try again in ${seconds} seconds.`;
  // Round up: "try again in 1 minute" after 61 seconds would be too early.
  return `Too many requests, try again in ${Math.ceil(seconds / 60)} minutes.`;
}

export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<ApiResult<T>> {
  const { method = "GET", body, headers = {}, fetchFn = fetch } = options;

  const sentToken = accessToken;
  let res = await send(path, method, body, headers, fetchFn);

  // A 401 on a call we made with a token usually means it expired (they last
  // 15 minutes). Get a new one and try once more. Not for /v1/auth/*: a 401
  // there is the real answer (e.g. wrong password), and refreshing from the
  // refresh call would loop. Except the few that need an access token.
  const usesAccessToken = !path.startsWith("/v1/auth/") || AUTH_PATHS_WITH_ACCESS_TOKEN.includes(path);
  if (res?.status === 401 && sentToken !== null && usesAccessToken) {
    // If the token changed while this request was out, someone else already
    // refreshed: just retry with the new one.
    const changedMeanwhile = accessToken !== sentToken;
    const haveNewToken = changedMeanwhile ? accessToken !== null : await refreshAccessToken(fetchFn);
    if (haveNewToken) res = await send(path, method, body, headers, fetchFn);
    // The refresh was refused. (Changed meanwhile to null = the user logged
    // out on purpose: nothing to announce.)
    else if (!changedMeanwhile && accessToken === null) for (const listener of sessionEndedListeners) listener();
  }

  if (!res) return { ok: false, status: 0, code: "NETWORK_ERROR", message: CANNOT_REACH_SERVER };

  const parsed: unknown = res.status === 204 ? undefined : await res.json().catch(() => undefined);
  if (res.ok) return { ok: true, status: res.status, data: parsed as T };

  const error = apiError(parsed) ?? { code: "HTTP_ERROR", message: "" };
  error.message = friendlyMessage(error.code, error.message);
  // The API's own text is "try again later"; the header says exactly when.
  // Done here, so every screen (Book button, create-event form, login)
  // shows the wait without its own code.
  if (error.code === "RATE_LIMITED") error.message = rateLimitMessage(res.headers.get("Retry-After"));
  return { ok: false, status: res.status, ...error };
}
