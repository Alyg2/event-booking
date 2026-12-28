// Load-balanced demo (issue 022): `npm run demo:lb`.
//
// Needs the "lb" profile running first:
//   docker compose --profile lb up -d --build --wait
// That gives nginx on :8080 in front of api-1 (:8081) and api-2 (:8082).
//
// Four parts, each printed under its own heading:
//   1. Round robin: requests through nginx alternate between the instances.
//   2. SSE fan-out: a stream open on api-1 receives a booking made on api-2.
//   3. Shared rate limit: failed logins through nginx, answered by both
//      instances, are counted together in Redis.
//   4. Failover: stop api-2; nginx keeps answering from api-1. Then start
//      api-2 again.
//
// Plain Node 22 (fetch, child_process), no dependencies. Safe to run again:
// it uses a fresh email for the rate-limit part and a new event each run.
// It writes to the dev database (a demo user and one event per run), like
// using the app by hand would.

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const NGINX = "http://localhost:8080";
const API_1 = "http://localhost:8081";
const API_2 = "http://localhost:8082";
const repoRoot = fileURLToPath(new URL("..", import.meta.url));

// A fixed demo account, created on the first run and reused after that, so
// re-runs don't use up the sign-up limit (5 an hour per IP). Not a secret.
const DEMO_USER = { email: "lb-demo@example.com", password: "lb-demo-password", displayName: "LB demo" };

// nginx adds X-Upstream: the container address that answered. Part 1 learns
// which address is which instance, so later parts can name them.
const instanceByAddress = new Map();

function heading(text) {
  console.log(`\n=== ${text} ===`);
}

function nameOf(upstream) {
  // During a retry nginx lists every server it tried: "a:3000, b:3000".
  return (upstream ?? "?")
    .split(", ")
    .map((address) => instanceByAddress.get(address) ?? address)
    .join(" then ");
}

async function json(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { "Content-Type": "application/json", ...init.headers },
  });
  const body = await res.json().catch(() => undefined);
  return { res, body };
}

function compose(...args) {
  const result = spawnSync("docker", ["compose", "--profile", "lb", ...args], { cwd: repoRoot, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`docker compose ${args.join(" ")} failed:\n${result.stderr}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntilHealthy(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${url}/v1/health`)).ok) return;
    } catch {
      // Not up yet.
    }
    await sleep(500);
  }
  throw new Error(`${url} did not become healthy`);
}

// ---- Part 1 ---------------------------------------------------------------

async function roundRobin() {
  heading("1. Round robin: 6 health checks through nginx (:8080)");
  for (let i = 1; i <= 6; i++) {
    const { res, body } = await json(`${NGINX}/v1/health`);
    instanceByAddress.set(res.headers.get("x-upstream"), body.instance);
    console.log(`  request ${i}: ${res.status} answered by ${body.instance}  (db ${body.db}, redis ${body.redis})`);
  }
}

// ---- Part 2 ---------------------------------------------------------------

// Logs in on api-1 directly, so part 2 can show api-2 accepting its token.
async function logInDemoUser() {
  let { res, body } = await json(`${API_1}/v1/auth/login`, {
    method: "POST",
    body: JSON.stringify({ email: DEMO_USER.email, password: DEMO_USER.password }),
  });
  if (res.status === 401) {
    ({ res, body } = await json(`${API_1}/v1/auth/signup`, { method: "POST", body: JSON.stringify(DEMO_USER) }));
  }
  if (!res.ok) throw new Error(`could not log in the demo user: ${res.status} ${JSON.stringify(body)}`);
  confirmDemoEmail();
  return body.accessToken;
}

// Creating an event needs a confirmed email address, and these instances run
// with email off, so there is no link to open. Confirm it in the local
// database instead.
function confirmDemoEmail() {
  const sql = `UPDATE users SET email_verified_at = now() WHERE email = '${DEMO_USER.email}' AND email_verified_at IS NULL`;
  compose("exec", "-T", "postgres", "psql", "-U", "event_booking", "-d", "event_booking", "-c", sql);
}

// Reads an SSE stream until the first `data:` line, ignoring `: ping`.
async function firstMessage(stream) {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) throw new Error("stream ended before any message");
    buffered += value;
    const line = buffered.split("\n").find((l) => l.startsWith("data: "));
    if (line) return JSON.parse(line.slice("data: ".length));
  }
}

async function sseFanOut() {
  heading("2. SSE fan-out: listen on api-1 (:8081), book through api-2 (:8082)");
  const token = await logInDemoUser();
  console.log(`  logged in ${DEMO_USER.email} on api-1 (the access token was signed by api-1)`);

  const auth = { Authorization: `Bearer ${token}` };
  const startsAt = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  const created = await json(`${API_2}/v1/events`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ title: `LB demo ${new Date().toISOString()}`, location: "Docker network", startsAt, totalSeats: 10 }),
  });
  if (created.res.status !== 201) throw new Error(`create event: ${created.res.status} ${JSON.stringify(created.body)}`);
  const event = created.body;
  console.log(`  api-2 accepted that token (same JWT_SECRET) and created event ${event.id}: ${event.seatsLeft} seats left`);

  const abort = new AbortController();
  const stream = await fetch(`${API_1}/v1/events/${event.id}/stream`, { signal: abort.signal });
  console.log(`  SSE stream open on api-1: ${stream.status} ${stream.headers.get("content-type")}`);
  const message = firstMessage(stream.body);
  // The stream is registered when the headers arrive; give api-1 a moment
  // so the test isn't racing its own subscription.
  await sleep(200);

  const booked = await json(`${API_2}/v1/events/${event.id}/bookings`, {
    method: "POST",
    headers: { ...auth, "Idempotency-Key": randomUUID() },
  });
  console.log(`  booked one seat through api-2: ${booked.res.status}`);

  const update = await Promise.race([
    message,
    sleep(5000).then(() => {
      throw new Error("no SSE message within 5 s");
    }),
  ]);
  console.log(`  api-1's stream received: ${JSON.stringify(update)}`);
  console.log(`  -> api-2 published to Redis; api-1 (subscribed) wrote it to its own stream. seatsLeft ${update.seatsLeft}`);
  abort.abort();
}

// ---- Part 3 ---------------------------------------------------------------

async function sharedRateLimit() {
  heading("3. Shared rate limit: wrong-password logins through nginx (5 failures per email per 15 min)");
  // A new email each run, so the demo can run again straight away.
  const email = `lb-demo-${randomUUID().slice(0, 8)}@example.com`;
  for (let i = 1; i <= 6; i++) {
    const { res, body } = await json(`${NGINX}/v1/auth/login`, {
      method: "POST",
      body: JSON.stringify({ email, password: "wrong password" }),
    });
    const retry = res.headers.get("retry-after");
    const extra = retry ? `, Retry-After ${retry}s` : "";
    console.log(`  attempt ${i}: ${res.status} ${body?.error?.code} from ${nameOf(res.headers.get("x-upstream"))}${extra}`);
  }
  console.log("  -> both instances added to the same Redis counter, so the 6th attempt is refused");
  console.log("     whichever instance gets it. Per-instance memory counters would allow 5 on each.");
}

// ---- Part 4 ---------------------------------------------------------------

async function failover() {
  heading("4. Failover: stop api-2, keep sending requests to nginx");
  console.log("  docker compose stop api-2 ...");
  compose("stop", "api-2");
  for (let i = 1; i <= 6; i++) {
    const started = Date.now();
    const { res, body } = await json(`${NGINX}/v1/health`);
    const tried = nameOf(res.headers.get("x-upstream"));
    console.log(`  request ${i}: ${res.status} answered by ${body?.instance}  (nginx tried: ${tried}, ${Date.now() - started} ms)`);
  }
  console.log("  -> no errors: a failed connection to api-2 is retried on api-1 (proxy_next_upstream),");
  console.log("     and api-2 is then left out for fail_timeout (passive health check).");

  console.log("  docker compose start api-2 ...");
  compose("start", "api-2");
  await waitUntilHealthy(API_2, 30_000);
  // nginx tries api-2 again once fail_timeout has passed and its name
  // resolves again; poll until both instances answer.
  const seen = new Set();
  const deadline = Date.now() + 30_000;
  while (seen.size < 2 && Date.now() < deadline) {
    const { body } = await json(`${NGINX}/v1/health`);
    seen.add(body.instance);
    if (seen.size < 2) await sleep(1000);
  }
  console.log(`  api-2 is back; nginx is balancing across: ${[...seen].sort().join(", ")}`);
}

try {
  await roundRobin();
  await sseFanOut();
  await sharedRateLimit();
  await failover();
  console.log("\nDone.");
} catch (err) {
  console.error(`\nDemo failed: ${err.message}`);
  console.error("Is the lb profile running? docker compose --profile lb up -d --build --wait");
  process.exit(1);
}
