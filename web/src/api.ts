// The one way the web app talks to the API. It sends JSON, attaches the
// access token, and turns every outcome into a value instead of throwing.

// The access token lives in this variable only: never localStorage or a
// cookie readable by JavaScript. Any script on the page (e.g. injected by an
// XSS bug) can read localStorage, and it survives forever; a variable
// disappears when the tab closes. The price: a page reload forgets it, until
// refresh tokens (issue 006) restore it.
let accessToken: string | null = null;

export function setAccessToken(token: string | null): void {
  accessToken = token;
}

export function getAccessToken(): string | null {
  return accessToken;
}

export type ApiResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; code: string; message: string };

type RequestOptions = {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  body?: unknown;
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

export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<ApiResult<T>> {
  const { method = "GET", body, fetchFn = fetch } = options;
  const headers = new Headers();
  if (body !== undefined) headers.set("Content-Type", "application/json");
  if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);

  let res: Response;
  try {
    res = await fetchFn(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    return { ok: false, status: 0, code: "NETWORK_ERROR", message: "Cannot reach the API" };
  }

  const parsed: unknown = res.status === 204 ? undefined : await res.json().catch(() => undefined);
  if (res.ok) return { ok: true, status: res.status, data: parsed as T };

  const error = apiError(parsed) ?? { code: "HTTP_ERROR", message: `The API responded with HTTP ${res.status}` };
  return { ok: false, status: res.status, ...error };
}
