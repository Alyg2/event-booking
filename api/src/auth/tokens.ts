import { jwtVerify, SignJWT } from "jose";

// Access tokens are short-lived on purpose: nothing is stored on the server,
// so a stolen token can't be revoked, only waited out.
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;

const ALGORITHM = "HS256";

function keyFrom(secret: string): Uint8Array {
  return new TextEncoder().encode(secret);
}

// A JWT whose only claims are who (sub = user id) and when (iat, exp).
// `now` is passed in so tests can control time instead of waiting.
export async function signAccessToken(secret: string, userId: number, now: Date): Promise<string> {
  const issuedAt = Math.floor(now.getTime() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: ALGORITHM, typ: "JWT" })
    .setSubject(String(userId))
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + ACCESS_TOKEN_TTL_SECONDS)
    .sign(keyFrom(secret));
}

// Returns the user id, or null for any token we didn't issue or that has
// expired. `algorithms` pins HS256: a token that says "alg: none" or any
// other algorithm is rejected before its signature is even considered.
export async function verifyAccessToken(secret: string, token: string, now: Date): Promise<number | null> {
  try {
    const { payload } = await jwtVerify(token, keyFrom(secret), {
      algorithms: [ALGORITHM],
      currentDate: now,
    });
    const userId = Number(payload.sub);
    return Number.isSafeInteger(userId) && userId > 0 ? userId : null;
  } catch {
    return null;
  }
}
