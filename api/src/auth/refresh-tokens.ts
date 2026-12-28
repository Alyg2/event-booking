export const REFRESH_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;

// A refresh token is an opaque token, sent in the refresh cookie.
export { hashOpaqueToken as hashRefreshToken, newOpaqueToken as newRefreshToken } from "./opaque-tokens.js";
