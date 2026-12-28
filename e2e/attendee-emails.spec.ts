import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { createVerifiedAccount, logIn, newIp, type Account } from "./accounts";
import { latestEmailTo } from "./emails";

// The organizer moves or cancels an event, and the person who booked it hears
// about it by email. The organizer works in the browser; the attendee's booking
// is set up through the API (booking by hand is tested in app.spec.ts).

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

async function openMyEvents(page: Page, organizer: Account) {
  await page.goto("/login");
  await logIn(page, organizer.email);
  await page.getByRole("link", { name: "My events" }).click();
}

test.beforeEach(async ({ page }) => {
  await page.setExtraHTTPHeaders({ "X-Forwarded-For": newIp() });
});

test("moving an event, then cancelling it, emails the attendee both times", async ({ page, request }) => {
  const organizer = await createVerifiedAccount(request);
  const attendee = await createVerifiedAccount(request);
  const event = await createEvent(request, organizer);
  await book(request, event.id, attendee);
  await openMyEvents(page, organizer);

  await page.getByRole("link", { name: "Edit" }).click();
  await expect(page.getByText("people who booked get an email")).toBeVisible();
  await page.getByLabel("Location").fill("The Park");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page).toHaveURL(`/events/${event.id}`);

  const moved = await latestEmailTo(attendee.email, `Subject: New time or place: ${event.title}\n`);
  expect(moved).toContain("Where: The Park\n");
  expect(moved).toContain(`/events/${event.id}\n`);

  await page.getByRole("link", { name: "My events" }).click();
  let question = "";
  page.once("dialog", (dialog) => {
    question = dialog.message();
    void dialog.accept();
  });
  await page.getByRole("button", { name: "Cancel event" }).click();
  await expect(page.getByText("Cancelled", { exact: true })).toBeVisible();
  expect(question).toContain("People who booked get an email");

  const cancelled = await latestEmailTo(attendee.email, `Subject: Cancelled: ${event.title}\n`);

  // The link in it leads to the event, which says the same.
  const link = cancelled.split("\n").find((line) => /^http\S+$/.test(line)) ?? "";
  await page.goto(link);
  await expect(page.getByRole("heading", { name: event.title })).toBeVisible();
  await expect(page.getByText(/cancelled/i).first()).toBeVisible();
});
