import { randomInt, randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { latestEmailTo } from "./emails";

// "Forgot password?", with the email read from the folder the server writes
// to. Every test uses its own address and its own IP (rate limits).

const OLD_PASSWORD = "three unrelated words";
const NEW_PASSWORD = "four other unrelated words";
const newIp = () => `10.${randomInt(256)}.${randomInt(256)}.${randomInt(256)}`;

async function createAccount(request: APIRequestContext): Promise<string> {
  const email = `e2e-${randomUUID()}@example.com`;
  const res = await request.post("/v1/auth/signup", {
    headers: { "X-Forwarded-For": newIp() },
    data: { email, password: OLD_PASSWORD, displayName: "E2E user" },
  });
  expect(res.status()).toBe(201);
  return email;
}

// The reset link in the newest email. Pass the previous link to wait for the
// next email instead.
async function resetLink(email: string, previous = ""): Promise<string> {
  let link = "";
  await expect(async () => {
    link = /^http\S+\/reset-password#\S+$/m.exec(await latestEmailTo(email))?.[0] ?? "";
    expect(link).not.toBe("");
    expect(link).not.toBe(previous);
  }).toPass({ timeout: 10_000 });
  return link;
}

async function askForLink(request: APIRequestContext, email: string, previous?: string): Promise<string> {
  const res = await request.post("/v1/auth/forgot-password", {
    headers: { "X-Forwarded-For": newIp() },
    data: { email },
  });
  expect(res.status()).toBe(202);
  return resetLink(email, previous);
}

async function choosePassword(page: Page, password: string) {
  await page.getByLabel("New password").fill(password);
  await page.getByRole("button", { name: "Change password" }).click();
}

async function logIn(page: Page, email: string, password: string) {
  const form = page.locator("form", { has: page.getByRole("heading", { name: "Log in" }) });
  await form.getByLabel("Email").fill(email);
  await form.getByLabel("Password").fill(password);
  await form.getByRole("button", { name: "Log in" }).click();
}

test.beforeEach(async ({ page }) => {
  await page.setExtraHTTPHeaders({ "X-Forwarded-For": newIp() });
});

test("forgot password: ask for a link, choose a new password, log in with it", async ({ page, request }) => {
  const email = await createAccount(request);

  await page.goto("/login");
  await page.getByRole("link", { name: "Forgot password?" }).click();
  await expect(page).toHaveURL("/forgot-password");
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Email me a link" }).click();
  await expect(page.getByRole("status")).toContainText(`If ${email} has an account`);

  await page.goto(await resetLink(email));
  // The token is taken out of the address bar.
  await expect(page).toHaveURL("/reset-password");
  // A refused password doesn't use the link up.
  await choosePassword(page, "password123");
  await expect(page.getByRole("alert")).toContainText("Password must be less common");
  await choosePassword(page, NEW_PASSWORD);
  await expect(page.getByRole("heading", { name: "Your password is changed" })).toBeVisible();

  await page.getByRole("main").getByRole("link", { name: "Log in" }).click();
  await logIn(page, email, OLD_PASSWORD);
  await expect(page.getByRole("alert")).toHaveText("Email or password is incorrect");
  await logIn(page, email, NEW_PASSWORD);
  await expect(page.getByRole("button", { name: "Log out" })).toBeVisible();
  // Home, not back to the reset page.
  await expect(page).toHaveURL("/");
});

test("a reset link that was already used offers a new one", async ({ page, request }) => {
  const email = await createAccount(request);
  const link = await askForLink(request, email);
  const used = await request.post("/v1/auth/reset-password", {
    headers: { "X-Forwarded-For": newIp() },
    data: { token: link.split("#")[1], password: NEW_PASSWORD },
  });
  expect(used.status()).toBe(204);

  await page.goto(link);
  await choosePassword(page, "one more set of words");

  await expect(page.getByRole("heading", { name: "This link doesn't work any more" })).toBeVisible();
  await page.getByRole("link", { name: "Get a new link" }).click();
  await expect(page).toHaveURL("/forgot-password");
});

test("the reset page without a token explains what to do", async ({ page }) => {
  await page.goto("/reset-password");

  await expect(page.getByRole("heading", { name: "Open the link from your email" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Get a new link" })).toBeVisible();
});

// Only the part after the "#" changes, so the browser doesn't load the page
// again: the page itself has to notice.
test("a newer link opened in the same tab replaces the old one", async ({ page, request }) => {
  const email = await createAccount(request);
  const older = await askForLink(request, email);
  const newer = await askForLink(request, email, older);

  await page.goto(older);
  await choosePassword(page, NEW_PASSWORD);
  await expect(page.getByRole("heading", { name: "This link doesn't work any more" })).toBeVisible();

  await page.evaluate((url) => window.location.assign(url), newer);
  await choosePassword(page, NEW_PASSWORD);

  await expect(page.getByRole("heading", { name: "Your password is changed" })).toBeVisible();
  await expect(page).toHaveURL("/reset-password");
});

test("resetting while logged in logs this browser out", async ({ page, request }) => {
  const email = await createAccount(request);
  await page.goto("/login");
  await logIn(page, email, OLD_PASSWORD);
  await expect(page.getByRole("button", { name: "Log out" })).toBeVisible();

  await page.goto(await askForLink(request, email));
  await expect(page.getByRole("button", { name: "Log out" })).toBeVisible();
  await choosePassword(page, NEW_PASSWORD);

  await expect(page.getByRole("heading", { name: "Your password is changed" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Log out" })).toHaveCount(0);
});
