import { beforeEach, describe, expect, it } from "vitest";
import { getAccessToken, setAccessToken } from "./api";
import { logIn, signUp } from "./auth";

const user = { id: 1, email: "aly@example.com", displayName: "Aly", createdAt: "2026-12-21T10:00:00.000Z" };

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
