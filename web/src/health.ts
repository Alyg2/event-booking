import { CANNOT_REACH_SERVER, SERVER_PROBLEM } from "./messages";

export type Health =
  | { status: "ok"; db: string; redis: string; instance: string }
  | { status: "error"; message: string };

// Never throws: every outcome becomes a Health value the page can show.
// fetch is a parameter so tests can pass a fake one.
export async function fetchHealth(fetchFn: typeof fetch = fetch): Promise<Health> {
  let res: Response;
  try {
    res = await fetchFn("/v1/health");
  } catch {
    return { status: "error", message: CANNOT_REACH_SERVER };
  }

  if (!res.ok) return { status: "error", message: SERVER_PROBLEM };
  const body: unknown = await res.json().catch(() => ({}));

  // instance: which API server answered (several can sit behind a load balancer).
  const { db, redis, instance } = body as { db: string; redis: string; instance: string };
  return { status: "ok", db, redis, instance };
}
