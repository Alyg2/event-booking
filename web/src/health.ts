export type Health =
  | { status: "ok"; db: string; redis: string; instance: string }
  | { status: "error"; message: string };

// Every API error looks like { error: { code, message } }.
function errorMessage(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || !("error" in body)) return undefined;
  const { error } = body;
  if (typeof error !== "object" || error === null || !("message" in error)) return undefined;
  return typeof error.message === "string" ? error.message : undefined;
}

// Never throws: every outcome becomes a Health value the page can show.
// fetch is a parameter so tests can pass a fake one.
export async function fetchHealth(fetchFn: typeof fetch = fetch): Promise<Health> {
  let res: Response;
  try {
    res = await fetchFn("/v1/health");
  } catch {
    return { status: "error", message: "Cannot reach the API" };
  }

  const body: unknown = await res.json().catch(() => undefined);

  if (!res.ok) {
    return { status: "error", message: errorMessage(body) ?? `The API responded with HTTP ${res.status}` };
  }

  // instance: which API server answered (several can sit behind a load balancer).
  const { db, redis, instance } = body as { db: string; redis: string; instance: string };
  return { status: "ok", db, redis, instance };
}
