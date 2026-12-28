import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { createAccount, createVerifiedAccount, logIn, newIp, type Account } from "./accounts";

// Finding an event on the home page by text and by date. Every test puts a
// made-up word of its own in its titles, so the events of other tests that run
// at the same time never show up in its results.

const newWord = () => `w${randomUUID().slice(0, 8)}`;

// Noon, `days` from today, where the browser is (same machine, same timezone).
function dayFromNow(days: number): { iso: string; input: string } {
  const now = new Date();
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 12);
  const two = (n: number) => String(n).padStart(2, "0");
  return {
    iso: date.toISOString(),
    input: `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`,
  };
}

async function createEvent(request: APIRequestContext, organizer: Account, title: string, days = 7, location = "Hall") {
  const res = await request.post("/v1/events", {
    headers: { Authorization: `Bearer ${organizer.token}` },
    data: { title, location, startsAt: dayFromNow(days).iso, totalSeats: 5 },
  });
  expect(res.status()).toBe(201);
}

const searchBox = (page: Page) => page.getByRole("searchbox", { name: "Search" });
const searchButton = (page: Page) => page.getByRole("button", { name: "Search", exact: true });
const eventLink = (page: Page, title: string) => page.getByRole("link", { name: title });

async function searchFor(page: Page, text: string) {
  await searchBox(page).fill(text);
  await searchButton(page).click();
}

test.beforeEach(async ({ page }) => {
  await page.setExtraHTTPHeaders({ "X-Forwarded-For": newIp() });
});

test("search by text; a reload keeps it and Back undoes it", async ({ page, request }) => {
  const word = newWord();
  const organizer = await createVerifiedAccount(request);
  await createEvent(request, organizer, `Jazz ${word}`, 7, "Library");
  await createEvent(request, organizer, `Chess ${word}`);
  await page.goto("/");

  // Any case, any order, and each word in a field of its own.
  await searchFor(page, `library ${word.toUpperCase()}`);

  await expect(page.getByRole("heading", { name: "Search results" })).toBeFocused();
  await expect(page.getByText("1 event matches.")).toBeInViewport();
  await expect(eventLink(page, `Jazz ${word}`)).toBeInViewport();
  await expect(page).toHaveURL(`/?q=library+${word.toUpperCase()}`);

  await searchFor(page, word);
  await expect(page.getByText("2 events match.")).toBeVisible();

  await page.reload();
  await expect(page.getByText("2 events match.")).toBeVisible();
  await expect(searchBox(page)).toHaveValue(word);

  await page.goBack();
  await expect(page.getByText("1 event matches.")).toBeVisible();
  await expect(searchBox(page)).toHaveValue(`library ${word.toUpperCase()}`);
  await expect(eventLink(page, `Chess ${word}`)).toHaveCount(0);

  await page.goBack();
  await expect(page.getByRole("heading", { name: "Upcoming events" })).toBeVisible();
  await expect(searchBox(page)).toHaveValue("");

  await page.goForward();
  await expect(page.getByText("1 event matches.")).toBeVisible();
});

test("search by date: both days are included", async ({ page, request }) => {
  const word = newWord();
  const organizer = await createVerifiedAccount(request);
  for (const days of [9, 10, 12, 13]) await createEvent(request, organizer, `Day ${days} ${word}`, days);
  await page.goto("/");

  await searchBox(page).fill(word);
  await page.getByLabel("From").fill(dayFromNow(10).input);
  await page.getByLabel("To", { exact: true }).fill(dayFromNow(12).input);
  await searchButton(page).click();

  await expect(page.getByText("2 events match.")).toBeVisible();
  await expect(eventLink(page, `Day 10 ${word}`)).toBeVisible();
  await expect(eventLink(page, `Day 12 ${word}`)).toBeVisible();
  await expect(page).toHaveURL(`/?q=${word}&from=${dayFromNow(10).input}&to=${dayFromNow(12).input}`);

  // Without the text: the dates alone.
  await searchBox(page).fill("");
  await searchButton(page).click();
  await expect(eventLink(page, `Day 10 ${word}`)).toBeVisible();
  await expect(eventLink(page, `Day 9 ${word}`)).toHaveCount(0);
});

test("dates the wrong way round are explained", async ({ page }) => {
  await page.goto("/");

  await page.getByLabel("From").fill(dayFromNow(12).input);
  await page.getByLabel("To", { exact: true }).fill(dayFromNow(10).input);
  await searchButton(page).click();

  await expect(page.getByRole("alert")).toHaveText("The “to” date is before the “from” date.");
});

test("no match says so, and Clear brings every event back", async ({ page, request }) => {
  const word = newWord();
  await createEvent(request, await createVerifiedAccount(request), `Jazz ${word}`, 1);
  await page.goto("/");

  await searchFor(page, `${word} nothing`);
  await expect(page.getByText("No events match your search.")).toBeVisible();
  await expect(page.getByText("No upcoming events yet.")).toHaveCount(0);
  await page.getByRole("button", { name: "Clear search" }).click();

  await expect(page).toHaveURL("/");
  await expect(page.getByRole("heading", { name: "Upcoming events" })).toBeFocused();
  await expect(searchBox(page)).toHaveValue("");
  await expect(page.getByText("Soonest first.")).toBeVisible();

  // The form's own Clear also empties what was typed but not searched for.
  await searchBox(page).fill("half a thought");
  await page.getByRole("button", { name: "Clear", exact: true }).click();
  await expect(searchBox(page)).toHaveValue("");
});

test("Load more continues a date search that starts now", async ({ page, request }) => {
  const word = newWord();
  // 21 events: one more than a page. An organizer may create 10 an hour.
  for (let i = 0; i < 21; i += 7) {
    const organizer = await createVerifiedAccount(request);
    for (let j = i; j < i + 7; j += 1) await createEvent(request, organizer, `No ${j} ${word}`, 5);
  }

  await page.goto(`/?q=${word}&to=${dayFromNow(6).input}`);
  await expect(page.getByText("Showing the first 20 events that match.")).toBeVisible();
  await page.getByRole("button", { name: "Load more" }).click();

  await expect(page.getByText("21 events match.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Load more" })).toHaveCount(0);
});

test("a slow answer to an old search doesn't replace the new one", async ({ page, request }) => {
  const word = newWord();
  const organizer = await createVerifiedAccount(request);
  await createEvent(request, organizer, `Slow ${word}`);
  await createEvent(request, organizer, `Quick ${word}`);
  await page.goto("/");
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route(/q=slow/, async (route) => {
    await released;
    await route.continue();
  });

  await searchFor(page, `slow ${word}`);
  await searchFor(page, `quick ${word}`);
  await expect(eventLink(page, `Quick ${word}`)).toBeVisible();
  const late = page.waitForResponse(/q=slow/);
  release();
  await (await late).finished();

  await expect(eventLink(page, `Quick ${word}`)).toBeVisible();
  await expect(eventLink(page, `Slow ${word}`)).toHaveCount(0);
});

test("the search survives opening an event and logging in; the logo clears it", async ({ page, request }) => {
  const word = newWord();
  const organizer = await createVerifiedAccount(request);
  await createEvent(request, organizer, `Jazz ${word}`, 1);
  const { email } = await createAccount(request);
  await page.goto("/");
  await searchFor(page, word);

  await eventLink(page, `Jazz ${word}`).click();
  await expect(page.getByRole("heading", { name: `Jazz ${word}` })).toBeVisible();
  await expect(page).toHaveTitle(`Jazz ${word} · Event booking`);
  await page.goBack();
  await expect(page.getByText("1 event matches.")).toBeVisible();

  await page.getByRole("link", { name: "Log in" }).click();
  await logIn(page, email);
  await expect(page).toHaveURL(`/?q=${word}`);
  await expect(page.getByText("1 event matches.")).toBeVisible();

  await page.getByRole("link", { name: "Event booking" }).click();
  await expect(page).toHaveURL("/");
  await expect(searchBox(page)).toHaveValue("");
  await expect(page.getByText("Soonest first.")).toBeVisible();
});

test("a broken link still shows the events that match the rest of it", async ({ page, request }) => {
  const word = newWord();
  await createEvent(request, await createVerifiedAccount(request), `Jazz ${word}`);

  await page.goto(`/?q=${word}&from=2027-02-30&to=%E0%A4%A&nonsense`);

  await expect(page.getByText("1 event matches.")).toBeVisible();
  await expect(page.getByLabel("From")).toHaveValue("");
});
