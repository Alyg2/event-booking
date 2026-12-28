import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { createAccount, createVerifiedAccount, logIn, newIp, PASSWORD, type Account } from "./accounts";
import { latestEmailTo } from "./emails";

// The account page: change your name, change your password, delete your
// account. Events and bookings are set up through the API.

const NEW_PASSWORD = "brand new password words";

async function createEvent(request: APIRequestContext, organizer: Account) {
  const title = `Gig ${randomUUID().slice(0, 8)}`;
  const startsAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const res = await request.post("/v1/events", {
    headers: { Authorization: `Bearer ${organizer.token}` },
    data: { title, location: "Town Hall", startsAt, totalSeats: 5 },
  });
  expect(res.status()).toBe(201);
  const { id } = (await res.json()) as { id: number };
  return { id, title };
}

async function book(request: APIRequestContext, eventId: number, attendee: Account) {
  const res = await request.post(`/v1/events/${eventId}/bookings`, {
    headers: { Authorization: `Bearer ${attendee.token}`, "Idempotency-Key": randomUUID() },
  });
  expect(res.status()).toBe(201);
}

const formWith = (page: Page, heading: string) =>
  page.locator("form", { has: page.getByRole("heading", { name: heading, exact: true }) });

// Log in and click your own name in the header.
async function openAccountPage(page: Page, email: string) {
  await page.goto("/login");
  await logIn(page, email);
  await page.getByRole("link", { name: "E2E user" }).click();
  await expect(page).toHaveURL("/account");
  await expect(page.getByRole("heading", { name: "Your account" })).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.setExtraHTTPHeaders({ "X-Forwarded-For": newIp() });
});

test("change your name: the header and your events show it without a reload", async ({ page, request }) => {
  const organizer = await createVerifiedAccount(request);
  const event = await createEvent(request, organizer);
  await openAccountPage(page, organizer.email);

  await page.getByLabel("Display name").fill("Grace");
  await page.getByRole("button", { name: "Save name" }).click();

  await expect(page.getByRole("status")).toHaveText("Your name is changed.");
  await expect(page.getByText("Logged in as Grace")).toBeVisible();
  await page.getByRole("link", { name: "My events" }).click();
  await page.getByRole("link", { name: event.title }).click();
  await expect(page.getByRole("definition").filter({ hasText: "Grace" })).toBeVisible();
});

test("change your password: you stay logged in, and only the new one logs in", async ({ page, request }) => {
  const { email } = await createAccount(request);
  await openAccountPage(page, email);
  const form = formWith(page, "Password");

  await form.getByLabel("Current password").fill("not my password");
  await form.getByLabel("New password").fill(NEW_PASSWORD);
  await form.getByRole("button", { name: "Change password" }).click();
  await expect(form.getByRole("alert")).toHaveText("That isn't your current password");

  await form.getByLabel("Current password").fill(PASSWORD);
  await form.getByRole("button", { name: "Change password" }).click();
  await expect(form.getByRole("status")).toContainText("Your password is changed.");
  // The refresh cookie still works.
  await page.reload();
  await expect(page.getByText("Logged in as E2E user")).toBeVisible();

  await page.getByRole("button", { name: "Log out" }).click();
  await page.getByRole("link", { name: "Log in" }).click();
  await logIn(page, email, PASSWORD);
  await expect(page.getByRole("alert")).toHaveText("Email or password is incorrect");
  await logIn(page, email, NEW_PASSWORD);
  await expect(page.getByText("Logged in as E2E user")).toBeVisible();
});

test("delete your account: your event is cancelled, your seat is free, and you can't log in", async ({
  page,
  request,
}) => {
  const person = await createVerifiedAccount(request);
  const friend = await createVerifiedAccount(request);
  const own = await createEvent(request, person);
  const booked = await createEvent(request, friend);
  await book(request, own.id, friend);
  await book(request, booked.id, person);
  await openAccountPage(page, person.email);
  const form = formWith(page, "Delete account");
  await expect(form.getByText("Your upcoming events are cancelled")).toBeVisible();

  await form.getByLabel("Your password").fill(PASSWORD);
  await form.getByRole("button", { name: "Delete my account" }).click();

  await expect(page).toHaveURL("/");
  await expect(page.getByRole("status")).toHaveText("Your account is deleted.");
  await expect(page.getByRole("link", { name: "Log in" })).toBeVisible();

  await latestEmailTo(friend.email, `Subject: Cancelled: ${own.title}\n`);
  await page.goto(`/events/${own.id}`);
  await expect(page.getByText("Cancelled", { exact: true })).toBeVisible();
  await expect(page.getByText("Deleted user")).toBeVisible();
  await page.goto(`/events/${booked.id}`);
  await expect(page.getByText("5 of 5")).toBeVisible();

  await page.getByRole("link", { name: "Log in" }).first().click();
  await logIn(page, person.email);
  await expect(page.getByRole("alert")).toHaveText("Email or password is incorrect");
});

test("logged out, the account page asks you to log in, and then shows your account", async ({ page, request }) => {
  const { email } = await createAccount(request);
  await page.goto("/account");

  await page.getByRole("main").getByRole("link", { name: "Log in" }).click();
  await logIn(page, email);

  await expect(page).toHaveURL("/account");
  await expect(page.getByText(email).first()).toBeVisible();
});

test("the banner about your email address stays one banner when you change your name, and goes with the account", async ({
  page,
  request,
}) => {
  const { email } = await createAccount(request);
  await openAccountPage(page, email);
  const banner = page.getByRole("region", { name: "Confirm your email address" });

  await page.getByLabel("Display name").fill("Grace");
  await page.getByRole("button", { name: "Save name" }).click();
  await expect(page.getByText("Logged in as Grace")).toBeVisible();
  await expect(banner).toHaveCount(1);

  await page.getByLabel("Your password").fill(PASSWORD);
  await page.getByRole("button", { name: "Delete my account" }).click();
  await expect(page.getByText("Your account is deleted.")).toBeVisible();
  await expect(banner).toHaveCount(0);
});
