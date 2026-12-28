import { beforeEach, describe, expect, it } from "vitest";
import { getAccessToken, setAccessToken } from "./api";
import {
  changeName,
  changePassword,
  deleteAccount,
  fetchMe,
  logIn,
  logOut,
  requestPasswordReset,
  resendVerification,
  resetPassword,
  restoreSession,
  signUp,
  verifyEmail,
} from "./auth";

const user = {
  id: 1,
  email: "aly@example.com",
  displayName: "Aly",
  emailVerified: false,
  isDemo: false,
  createdAt: "2026-12-21T10:00:00.000Z",
};

function respondWith(status: number, body: unknown): typeof fetch {
  return async () => new Response(JSON.stringify(body), { status });
}

beforeEach(() => {
  setAccessToken(null);
});

describe("logIn and signUp", () => {
  it("keep the access token in memory and return the user", async () => {
    const result = await logIn(
      { email: "aly@example.com", password: "correct horse" },
      respondWith(200, { user, accessToken: "token-1" }),
    );

    expect(result).toEqual({ ok: true, status: 200, data: user });
    expect(getAccessToken()).toBe("token-1");

    await signUp(
      { email: "aly@example.com", password: "correct horse", displayName: "Aly" },
      respondWith(201, { user, accessToken: "token-2" }),
    );
    expect(getAccessToken()).toBe("token-2");
  });

  it("leave the token alone and pass the error on when the API refuses", async () => {
    const result = await logIn(
      { email: "aly@example.com", password: "nope" },
      respondWith(401, { error: { code: "INVALID_CREDENTIALS", message: "Email or password is incorrect" } }),
    );

    expect(result).toEqual({
      ok: false,
      status: 401,
      code: "INVALID_CREDENTIALS",
      message: "Email or password is incorrect",
    });
    expect(getAccessToken()).toBeNull();
  });
});

describe("restoreSession", () => {
  it("refreshes, then fetches the user with the new access token", async () => {
    const urls: string[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      urls.push(String(input));
      if (String(input) === "/v1/auth/refresh") return new Response(JSON.stringify({ accessToken: "t" }), { status: 200 });
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer t");
      return new Response(JSON.stringify(user), { status: 200 });
    };

    expect(await restoreSession(fetchFn)).toEqual(user);
    expect(urls).toEqual(["/v1/auth/refresh", "/v1/me"]);
    expect(getAccessToken()).toBe("t");
  });

  it("returns null without asking for the user when there is no session", async () => {
    const urls: string[] = [];
    const fetchFn: typeof fetch = async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ error: { code: "UNAUTHENTICATED", message: "No" } }), { status: 401 });
    };

    expect(await restoreSession(fetchFn)).toBeNull();
    expect(urls).toEqual(["/v1/auth/refresh"]);
  });
});

describe("requestPasswordReset and resetPassword", () => {
  function recorder(status: number, body: string | null) {
    const calls: { url: string; method: string | undefined; body: unknown }[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), method: init?.method, body: JSON.parse(String(init?.body)) });
      return new Response(body, { status });
    };
    return { calls, fetchFn };
  }

  it("send the email address, and the token with the new password", async () => {
    const asked = recorder(202, "{}");
    expect((await requestPasswordReset("aly@example.com", asked.fetchFn)).ok).toBe(true);
    expect(asked.calls).toEqual([
      { url: "/v1/auth/forgot-password", method: "POST", body: { email: "aly@example.com" } },
    ]);

    const changed = recorder(204, null);
    expect((await resetPassword({ token: "t", password: "new words here" }, changed.fetchFn)).ok).toBe(true);
    expect(changed.calls).toEqual([
      { url: "/v1/auth/reset-password", method: "POST", body: { token: "t", password: "new words here" } },
    ]);
  });
});

describe("confirming an email address", () => {
  it("sends the token from the link", async () => {
    const calls: { url: string; method: string | undefined; body: unknown }[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), method: init?.method, body: JSON.parse(String(init?.body)) });
      return new Response(null, { status: 204 });
    };

    expect((await verifyEmail("t", fetchFn)).ok).toBe(true);

    expect(calls).toEqual([{ url: "/v1/auth/verify-email", method: "POST", body: { token: "t" } }]);
  });

  it("asks for a new link, also when the access token has just expired", async () => {
    setAccessToken("expired");
    const calls: string[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push(String(input));
      if (String(input) === "/v1/auth/refresh") return new Response(JSON.stringify({ accessToken: "new" }));
      const accepted = new Headers(init?.headers).get("Authorization") === "Bearer new";
      return new Response("{}", { status: accepted ? 202 : 401 });
    };

    expect((await resendVerification(fetchFn)).ok).toBe(true);

    const path = "/v1/auth/resend-verification";
    expect(calls).toEqual([path, "/v1/auth/refresh", path]);
  });

  it("fetchMe returns the user as the server knows them now", async () => {
    const result = await fetchMe(respondWith(200, { ...user, emailVerified: true }));

    expect(result).toEqual({ ok: true, status: 200, data: { ...user, emailVerified: true } });
  });
});

describe("the account page", () => {
  type Call = { url: string; method: string | undefined; body: unknown };

  // Refuses the first token as expired, as after 15 minutes on the page.
  function apiWithExpiredToken(answer: () => Response) {
    setAccessToken("expired");
    const calls: Call[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      if (String(input) === "/v1/auth/refresh") return new Response(JSON.stringify({ accessToken: "new" }));
      if (new Headers(init?.headers).get("Authorization") !== "Bearer new") return new Response("{}", { status: 401 });
      calls.push({ url: String(input), method: init?.method, body: JSON.parse(String(init?.body)) });
      return answer();
    };
    return { calls, fetchFn };
  }

  it("changes the name and returns the user", async () => {
    const { calls, fetchFn } = apiWithExpiredToken(() => new Response(JSON.stringify(user)));

    expect(await changeName("Aly", fetchFn)).toEqual({ ok: true, status: 200, data: user });

    expect(calls).toEqual([{ url: "/v1/me", method: "PATCH", body: { displayName: "Aly" } }]);
  });

  it("changes the password, also when the access token has just expired", async () => {
    const { calls, fetchFn } = apiWithExpiredToken(() => new Response(null, { status: 204 }));
    const input = { currentPassword: "old words", newPassword: "new words" };

    expect((await changePassword(input, fetchFn)).ok).toBe(true);

    expect(calls).toEqual([{ url: "/v1/auth/change-password", method: "POST", body: input }]);
    expect(getAccessToken()).toBe("new");
  });

  it("deletes the account and forgets the access token", async () => {
    const { calls, fetchFn } = apiWithExpiredToken(() => new Response(null, { status: 204 }));

    expect((await deleteAccount("my words", fetchFn)).ok).toBe(true);

    expect(calls).toEqual([{ url: "/v1/me/delete", method: "POST", body: { password: "my words" } }]);
    expect(getAccessToken()).toBeNull();
  });

  it("stays logged in when the password was wrong", async () => {
    const wrong = { error: { code: "WRONG_PASSWORD", message: "That isn't your current password" } };
    const { fetchFn } = apiWithExpiredToken(() => new Response(JSON.stringify(wrong), { status: 403 }));

    expect(await deleteAccount("nope", fetchFn)).toMatchObject({ ok: false, message: wrong.error.message });

    expect(getAccessToken()).toBe("new");
  });
});

describe("logOut", () => {
  it("POSTs to /v1/auth/logout and forgets the access token", async () => {
    setAccessToken("t");
    const calls: { url: string; method: string | undefined }[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), method: init?.method });
      return new Response(null, { status: 204 });
    };

    await logOut(fetchFn);

    expect(calls).toEqual([{ url: "/v1/auth/logout", method: "POST" }]);
    expect(getAccessToken()).toBeNull();
  });

  it("forgets the token even if the API can't be reached, and reports the failure", async () => {
    setAccessToken("t");
    const fetchFn: typeof fetch = async () => {
      throw new TypeError("Failed to fetch");
    };

    const result = await logOut(fetchFn);

    expect(getAccessToken()).toBeNull();
    // The cookie is still there, so the page must be able to say so.
    expect(result.ok).toBe(false);
  });

  it("forgets the token at once, without waiting for a slow server", () => {
    setAccessToken("t");

    void logOut(() => new Promise<Response>(() => {})); // never answers

    expect(getAccessToken()).toBeNull();
  });
});
