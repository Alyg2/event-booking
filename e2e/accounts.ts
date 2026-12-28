import { randomInt, randomUUID } from "node:crypto";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { latestEmailTo } from "./emails";

// Accounts for the tests. Every test makes its own, from its own IP address,
// so the rate limits stay on without tests using up each other's.

export const PASSWORD = "three unrelated words";
export const newEmail = () => `e2e-${randomUUID()}@example.com`;
export const newIp = () => `10.${randomInt(256)}.${randomInt(256)}.${randomInt(256)}`;

export type Account = { email: string; token: string };

// Signs up through the API. The email address isn't confirmed yet.
export async function createAccount(request: APIRequestContext): Promise<Account> {
  const email = newEmail();
  const res = await request.post("/v1/auth/signup", {
    headers: { "X-Forwarded-For": newIp() },
    data: { email, password: PASSWORD, displayName: "E2E user" },
  });
  expect(res.status()).toBe(201);
  const { accessToken } = (await res.json()) as { accessToken: string };
  return { email, token: accessToken };
}

// Someone who may create events: uses the link in the real email, like
// everybody else. There is no back door for tests.
export async function createVerifiedAccount(request: APIRequestContext): Promise<Account> {
  const account = await createAccount(request);
  const link = await linkInEmail(account.email, "/verify-email");
  const res = await request.post("/v1/auth/verify-email", {
    headers: { "X-Forwarded-For": newIp() },
    data: { token: link.split("#")[1] },
  });
  expect(res.status()).toBe(204);
  return account;
}

// The link to this page in the newest email that has one. Pass the previous
// link to wait for the next email instead.
export async function linkInEmail(email: string, path: string, previous = ""): Promise<string> {
  let link = "";
  await expect(async () => {
    const text = await latestEmailTo(email, `${path}#`);
    link = text.split("\n").find((line) => line.includes(`${path}#`)) ?? "";
    expect(link).toMatch(/^http\S+$/);
    expect(link).not.toBe(previous);
  }).toPass({ timeout: 10_000 });
  return link;
}

export async function logIn(page: Page, email: string, password = PASSWORD) {
  const form = page.locator("form", { has: page.getByRole("heading", { name: "Log in" }) });
  await form.getByLabel("Email").fill(email);
  await form.getByLabel("Password").fill(password);
  await form.getByRole("button", { name: "Log in" }).click();
}

export async function signUp(page: Page, email: string) {
  await page.goto("/login");
  const form = page.locator("form", { has: page.getByRole("heading", { name: "Sign up" }) });
  await form.getByLabel("Display name").fill("Ada");
  await form.getByLabel("Email").fill(email);
  await form.getByLabel("Password").fill(PASSWORD);
  await form.getByRole("button", { name: "Create account" }).click();
}
