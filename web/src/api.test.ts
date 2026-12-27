import { beforeEach, describe, expect, it } from "vitest";
import { apiRequest, getAccessToken, onSessionEnded, rateLimitMessage, refreshAccessToken, setAccessToken } from "./api";

type Call = { url: string; init: RequestInit | undefined };

function fakeFetch(status: number, body?: unknown) {
  const calls: Call[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return new Response(body === undefined ? null : JSON.stringify(body), { status });
  };
  return { fetchFn, calls };
}

const headersOf = (call: Call | undefined) => new Headers(call?.init?.headers);

beforeEach(() => {
  setAccessToken(null);
});

describe("apiRequest", () => {
  it("returns the parsed body on success", async () => {
    const { fetchFn, calls } = fakeFetch(200, { id: 1 });

    const result = await apiRequest("/v1/me", { fetchFn });

    expect(result).toEqual({ ok: true, status: 200, data: { id: 1 } });
    expect(calls[0]?.url).toBe("/v1/me");
    expect(calls[0]?.init?.method).toBe("GET");
  });

  it("sends a JSON body with its content type", async () => {
    const { fetchFn, calls } = fakeFetch(201, {});

    await apiRequest("/v1/auth/signup", { method: "POST", body: { email: "a@b.c" }, fetchFn });

    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.body).toBe('{"email":"a@b.c"}');
    expect(headersOf(calls[0]).get("Content-Type")).toBe("application/json");
  });

  it("sends the in-memory access token as a Bearer header, and none when logged out", async () => {
    const { fetchFn, calls } = fakeFetch(200, {});

    await apiRequest("/v1/me", { fetchFn });
    setAccessToken("abc.def.ghi");
    await apiRequest("/v1/me", { fetchFn });

    expect(headersOf(calls[0]).has("Authorization")).toBe(false);
    expect(headersOf(calls[1]).get("Authorization")).toBe("Bearer abc.def.ghi");
    expect(getAccessToken()).toBe("abc.def.ghi");
  });

  it("returns the API's error code and message", async () => {
    const { fetchFn } = fakeFetch(409, { error: { code: "EMAIL_TAKEN", message: "Taken" } });

    expect(await apiRequest("/v1/auth/signup", { method: "POST", body: {}, fetchFn })).toEqual({
      ok: false,
      status: 409,
      code: "EMAIL_TAKEN",
      message: "Taken",
    });
  });

  it("handles an error that isn't in our format", async () => {
    const fetchFn: typeof fetch = async () => new Response("Bad Gateway", { status: 502 });

    expect(await apiRequest("/v1/me", { fetchFn })).toEqual({
      ok: false,
      status: 502,
      code: "HTTP_ERROR",
      message: "Something went wrong on our side. Please try again in a moment.",
    });
  });

  it("reports a network failure without throwing", async () => {
    const fetchFn: typeof fetch = async () => {
      throw new TypeError("Failed to fetch");
    };

    expect(await apiRequest("/v1/me", { fetchFn })).toEqual({
      ok: false,
      status: 0,
      code: "NETWORK_ERROR",
      message: "We can't reach the server. Check your connection and try again.",
    });
  });

  it("returns no data for 204 No Content", async () => {
    const { fetchFn } = fakeFetch(204);

    expect(await apiRequest("/v1/auth/logout", { method: "POST", fetchFn })).toEqual({
      ok: true,
      status: 204,
      data: undefined,
    });
  });
});

// A fake API: `/v1/me` accepts only `goodToken`; `/v1/auth/refresh` answers
// with `refreshStatus` and hands out `goodToken`. Every call is recorded.
function fakeApi({ goodToken = "new-token", refreshStatus = 200, meAlways401 = false } = {}) {
  const calls: { url: string; authorization: string | null; init: RequestInit | undefined }[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    const authorization = new Headers(init?.headers).get("Authorization");
    calls.push({ url, authorization, init });
    if (url === "/v1/auth/refresh") {
      // Answer on a later turn of the event loop, so requests that fail
      // meanwhile find the refresh still in flight.
      await new Promise((resolve) => setTimeout(resolve, 0));
      return refreshStatus === 200
        ? new Response(JSON.stringify({ accessToken: goodToken }), { status: 200 })
        : new Response(JSON.stringify({ error: { code: "UNAUTHENTICATED", message: "No" } }), { status: 401 });
    }
    if (!meAlways401 && authorization === `Bearer ${goodToken}`) {
      return new Response(JSON.stringify({ id: 1 }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: { code: "UNAUTHENTICATED", message: "Expired" } }), { status: 401 });
  };
  const urls = () => calls.map((call) => call.url);
  return { fetchFn, calls, urls };
}

describe("refreshAccessToken", () => {
  it("POSTs to /v1/auth/refresh and keeps the new access token", async () => {
    const { fetchFn, calls } = fakeApi();

    expect(await refreshAccessToken(fetchFn)).toBe(true);

    expect(calls[0]?.url).toBe("/v1/auth/refresh");
    expect(calls[0]?.init?.method).toBe("POST");
    // Same-origin requests carry the HttpOnly cookie; the page never sees it.
    expect(calls[0]?.init?.credentials).toBe("same-origin");
    expect(getAccessToken()).toBe("new-token");
  });

  it("forgets the access token when the refresh is refused", async () => {
    setAccessToken("old-token");
    const { fetchFn } = fakeApi({ refreshStatus: 401 });

    expect(await refreshAccessToken(fetchFn)).toBe(false);
    expect(getAccessToken()).toBeNull();
  });

  it("keeps the access token on a network error (the session may still be fine)", async () => {
    setAccessToken("old-token");
    const fetchFn: typeof fetch = async () => {
      throw new TypeError("Failed to fetch");
    };

    expect(await refreshAccessToken(fetchFn)).toBe(false);
    expect(getAccessToken()).toBe("old-token");
  });

  it("keeps the access token when the server is busy or broken: only a 401 ends the session", async () => {
    for (const status of [429, 503]) {
      setAccessToken("old-token");
      const { fetchFn } = fakeFetch(status, { error: { code: "X", message: "x" } });

      expect(await refreshAccessToken(fetchFn), String(status)).toBe(false);
      expect(getAccessToken(), String(status)).toBe("old-token");
    }
  });

  it("is single-flight: callers during a refresh share it instead of starting another", async () => {
    const { fetchFn, urls } = fakeApi();

    const results = await Promise.all([refreshAccessToken(fetchFn), refreshAccessToken(fetchFn)]);

    expect(results).toEqual([true, true]);
    expect(urls()).toEqual(["/v1/auth/refresh"]);

    // Once it has finished, the next call refreshes again.
    await refreshAccessToken(fetchFn);
    expect(urls()).toEqual(["/v1/auth/refresh", "/v1/auth/refresh"]);
  });
});

describe("apiRequest on a 401", () => {
  it("refreshes once and retries with the new token", async () => {
    setAccessToken("expired-token");
    const { fetchFn, calls, urls } = fakeApi();

    const result = await apiRequest("/v1/me", { fetchFn });

    expect(result).toEqual({ ok: true, status: 200, data: { id: 1 } });
    expect(urls()).toEqual(["/v1/me", "/v1/auth/refresh", "/v1/me"]);
    expect(calls[2]?.authorization).toBe("Bearer new-token");
  });

  it("resends extra headers (e.g. Idempotency-Key) unchanged on the retry", async () => {
    setAccessToken("expired-token");
    const { fetchFn, calls } = fakeApi();

    await apiRequest("/v1/me", { headers: { "Idempotency-Key": "key-1" }, fetchFn });

    expect(headersOf({ url: "", init: calls[0]?.init }).get("Idempotency-Key")).toBe("key-1");
    expect(headersOf({ url: "", init: calls[2]?.init }).get("Idempotency-Key")).toBe("key-1");
    expect(calls[2]?.authorization).toBe("Bearer new-token");
  });

  it("makes exactly one refresh call for two simultaneous 401s", async () => {
    setAccessToken("expired-token");
    const { fetchFn, urls } = fakeApi();

    const results = await Promise.all([apiRequest("/v1/me", { fetchFn }), apiRequest("/v1/me", { fetchFn })]);

    expect(results.map((result) => result.ok)).toEqual([true, true]);
    expect(urls().filter((url) => url === "/v1/auth/refresh")).toHaveLength(1);
    expect(urls()).toHaveLength(5); // 2 failures, 1 refresh, 2 retries
  });

  it("retries without refreshing if the token changed while the request was out", async () => {
    setAccessToken("expired-token");
    const calls: string[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      const authorization = new Headers(init?.headers).get("Authorization");
      calls.push(`${String(input)} ${authorization}`);
      if (authorization === "Bearer expired-token") {
        // Meanwhile, another request refreshed and stored a new token.
        setAccessToken("new-token");
        return new Response(JSON.stringify({ error: { code: "UNAUTHENTICATED", message: "Expired" } }), { status: 401 });
      }
      return new Response(JSON.stringify({ id: 1 }), { status: 200 });
    };

    const result = await apiRequest("/v1/me", { fetchFn });

    expect(result.ok).toBe(true);
    expect(calls).toEqual(["/v1/me Bearer expired-token", "/v1/me Bearer new-token"]);
  });

  it("returns the 401 and forgets the token when the refresh fails, without retrying", async () => {
    setAccessToken("expired-token");
    const { fetchFn, urls } = fakeApi({ refreshStatus: 401 });

    const result = await apiRequest("/v1/me", { fetchFn });

    expect(result).toMatchObject({ ok: false, status: 401, code: "UNAUTHENTICATED" });
    expect(urls()).toEqual(["/v1/me", "/v1/auth/refresh"]);
    expect(getAccessToken()).toBeNull();
  });

  it("retries only once: a second 401 is returned as it is", async () => {
    setAccessToken("expired-token");
    const { fetchFn, urls } = fakeApi({ meAlways401: true });

    const result = await apiRequest("/v1/me", { fetchFn });

    expect(result).toMatchObject({ ok: false, status: 401 });
    expect(urls()).toEqual(["/v1/me", "/v1/auth/refresh", "/v1/me"]);
  });

  it("doesn't refresh for a request sent without a token, or for the auth endpoints", async () => {
    const { fetchFn, urls } = fakeApi();

    await apiRequest("/v1/me", { fetchFn });
    setAccessToken("expired-token");
    await apiRequest("/v1/auth/login", { method: "POST", body: {}, fetchFn });

    expect(urls()).toEqual(["/v1/me", "/v1/auth/login"]);
  });
});

describe("onSessionEnded", () => {
  it("fires when a request finds out that the session is over", async () => {
    let ended = 0;
    const stop = onSessionEnded(() => (ended += 1));
    setAccessToken("expired-token");

    await apiRequest("/v1/me", { fetchFn: fakeApi({ refreshStatus: 401 }).fetchFn });
    expect(ended).toBe(1);

    stop();
    setAccessToken("expired-token");
    await apiRequest("/v1/me", { fetchFn: fakeApi({ refreshStatus: 401 }).fetchFn });
    expect(ended).toBe(1);
  });

  it("stays quiet for a visitor, a successful refresh, and a request that was out during log out", async () => {
    let ended = 0;
    const stop = onSessionEnded(() => (ended += 1));

    await apiRequest("/v1/me", { fetchFn: fakeApi().fetchFn }); // no token sent
    setAccessToken("expired-token");
    await apiRequest("/v1/me", { fetchFn: fakeApi().fetchFn }); // refreshed
    setAccessToken("t");
    const loggedOutMeanwhile: typeof fetch = async () => {
      setAccessToken(null);
      return new Response("{}", { status: 401 });
    };
    await apiRequest("/v1/me", { fetchFn: loggedOutMeanwhile });

    expect(ended).toBe(0);
    stop();
  });
});

describe("rateLimitMessage", () => {
  it("says how long to wait, from Retry-After in seconds", () => {
    expect(rateLimitMessage("42")).toBe("Too many requests, try again in 42 seconds.");
    expect(rateLimitMessage("1")).toBe("Too many requests, try again in 1 second.");
  });

  it("rounds long waits to minutes", () => {
    expect(rateLimitMessage("120")).toBe("Too many requests, try again in 2 minutes.");
    expect(rateLimitMessage("61")).toBe("Too many requests, try again in 2 minutes.");
    expect(rateLimitMessage("3600")).toBe("Too many requests, try again in 60 minutes.");
  });

  it("falls back to a vague message without a usable Retry-After", () => {
    for (const header of [null, "", "soon", "0", "-5", "Wed, 21 Oct 2026 07:28:00 GMT"]) {
      expect(rateLimitMessage(header), String(header)).toBe("Too many requests, try again in a moment.");
    }
  });
});

describe("apiRequest on 429 RATE_LIMITED", () => {
  it("replaces the message with one that says how long to wait", async () => {
    const fetchFn: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { code: "RATE_LIMITED", message: "Too many requests, try again later" } }), {
        status: 429,
        headers: { "Retry-After": "40" },
      });

    const result = await apiRequest("/v1/events/1/bookings", { method: "POST", fetchFn });

    expect(result).toEqual({
      ok: false,
      status: 429,
      code: "RATE_LIMITED",
      message: "Too many requests, try again in 40 seconds.",
    });
  });
});
