import { randomInt, randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

// The main flows, in a real browser against the real API, Postgres and Redis.
// Every test makes its own users and events, so they can run in parallel and
// in any order. Whatever isn't being tested is set up through the API.

const PASSWORD = "three unrelated words";
const newEmail = () => `e2e-${randomUUID()}@example.com`;
const newIp = () => `10.${randomInt(256)}.${randomInt(256)}.${randomInt(256)}`;

type Account = { email: string; token: string };

async function createAccount(request: APIRequestContext): Promise<Account> {
  const email = newEmail();
  const res = await request.post("/v1/auth/signup", {
    headers: { "X-Forwarded-For": newIp() },
    data: { email, password: PASSWORD, displayName: "E2E user" },
  });
  expect(res.status()).toBe(201);
  const { accessToken } = (await res.json()) as { accessToken: string };
  return { email, token: accessToken };
}

async function createEvent(request: APIRequestContext, organizer: Account, totalSeats: number) {
  const title = `Gig ${randomUUID().slice(0, 8)}`;
  const startsAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const res = await request.post("/v1/events", {
    headers: { Authorization: `Bearer ${organizer.token}` },
    data: { title, location: "Town Hall", startsAt, totalSeats },
  });
  expect(res.status()).toBe(201);
  const { id } = (await res.json()) as { id: number };
  return { id, title };
}

async function logIn(page: Page, email: string) {
  await page.goto("/login");
  const form = page.locator("form", { has: page.getByRole("heading", { name: "Log in" }) });
  await form.getByLabel("Email").fill(email);
  await form.getByLabel("Password").fill(PASSWORD);
  await form.getByRole("button", { name: "Log in" }).click();
  await expect(page.getByRole("button", { name: "Log out" })).toBeVisible();
}

async function signUp(page: Page, email: string) {
  await page.goto("/login");
  const form = page.locator("form", { has: page.getByRole("heading", { name: "Sign up" }) });
  await form.getByLabel("Display name").fill("Ada");
  await form.getByLabel("Email").fill(email);
  await form.getByLabel("Password").fill(PASSWORD);
  await form.getByRole("button", { name: "Create account" }).click();
}

test.beforeEach(async ({ page }) => {
  await page.setExtraHTTPHeaders({ "X-Forwarded-For": newIp() });
});

test("sign up logs you in and shows the home page", async ({ page }) => {
  await signUp(page, newEmail());

  await expect(page).toHaveURL("/");
  await expect(page.getByText("Logged in as Ada")).toBeVisible();
});

test("signing up with an existing email is refused", async ({ page, request }) => {
  const { email } = await createAccount(request);

  await signUp(page, email);

  await expect(page.getByRole("alert")).toHaveText("An account with this email already exists");
  await expect(page).toHaveURL("/login");
});

test("log in, and stay logged in after a reload", async ({ page, request }) => {
  const { email } = await createAccount(request);

  await logIn(page, email);
  await expect(page).toHaveURL("/");
  await page.reload();

  await expect(page.getByText("Logged in as E2E user")).toBeVisible();
});

test("log out lands on the home page, and a reload doesn't log you back in", async ({ page, request }) => {
  const { email } = await createAccount(request);
  await logIn(page, email);
  await page.getByRole("link", { name: "My bookings" }).click();
  await expect(page).toHaveURL("/my-bookings");

  const answered = page.waitForResponse("**/v1/auth/logout");
  await page.getByRole("button", { name: "Log out" }).click();

  await expect(page).toHaveURL("/");
  await answered;
  await page.reload();
  await expect(page.getByRole("link", { name: "Log in" })).toBeVisible();
});

test("book a seat, then cancel the booking", async ({ page, request }) => {
  const event = await createEvent(request, await createAccount(request), 5);
  await logIn(page, (await createAccount(request)).email);
  await page.goto(`/events/${event.id}`);
  await expect(page.getByText("5 of 5")).toBeVisible();

  await page.getByRole("button", { name: "Book a seat" }).click();

  await expect(page.getByRole("status")).toHaveText("You're booked. See you there!");
  await expect(page.getByText("4 of 5")).toBeVisible();

  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "Cancel booking" }).click();

  await expect(page.getByRole("status")).toHaveText("Your booking is cancelled.");
  await expect(page.getByText("5 of 5")).toBeVisible();
  await expect(page.getByRole("button", { name: "Book a seat" })).toBeVisible();
});

test("a full event says why you can't book", async ({ page, request }) => {
  const organizer = await createAccount(request);
  const event = await createEvent(request, organizer, 1);
  const booked = await request.post(`/v1/events/${event.id}/bookings`, {
    headers: { Authorization: `Bearer ${organizer.token}`, "Idempotency-Key": randomUUID() },
  });
  expect(booked.status()).toBe(201);
  await logIn(page, (await createAccount(request)).email);

  await page.goto(`/events/${event.id}`);

  await expect(page.getByText("This event is full.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Book a seat" })).toHaveCount(0);
});

test("edit my event: the form is pre-filled and the change is saved", async ({ page, request }) => {
  const organizer = await createAccount(request);
  const event = await createEvent(request, organizer, 5);
  await logIn(page, organizer.email);
  await page.getByRole("link", { name: "My events" }).click();
  await page.getByRole("link", { name: "Edit" }).click();
  await expect(page.getByLabel("Title")).toHaveValue(event.title);
  await expect(page.getByLabel("Seats")).toHaveValue("5");

  await page.getByLabel("Location").fill("The Park");
  await page.getByRole("button", { name: "Save changes" }).click();

  await expect(page).toHaveURL(`/events/${event.id}`);
  await expect(page.getByText("The Park")).toBeVisible();
});
