// The published demo login. NOT a secret: it is printed in the README on
// purpose, so visitors can try booking without signing up. Anyone can use
// (and mess up) this account; the nightly reset puts it back. Its name and
// password can't be changed, and it can't be deleted (auth/middleware.ts).
//
// In a file of its own, because both the seed and the running app need it.
export const DEMO_ATTENDEE = { email: "demo@example.com", password: "demo-password" } as const;
