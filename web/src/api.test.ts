import { beforeEach, describe, expect, it } from "vitest";
import { apiRequest, getAccessToken, setAccessToken } from "./api";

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
      message: "The API responded with HTTP 502",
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
      message: "Cannot reach the API",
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
