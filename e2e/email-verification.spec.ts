import { expect, test, type Page } from "@playwright/test";
import { createAccount, linkInEmail, logIn, newEmail, newIp, signUp } from "./accounts";

// Confirming the email address after sign-up, with the email read from the
// folder the server writes to.

const banner = (page: Page) => page.getByRole("region", { name: "Confirm your email address" });
const confirmButton = (page: Page) => page.getByRole("button", { name: "Confirm my email address" });

test.beforeEach(async ({ page }) => {
  await page.setExtraHTTPHeaders({ "X-Forwarded-For": newIp() });
});

test("sign up, can't create events yet, confirm the address, create one", async ({ page }) => {
  // One long word, without hyphens to break at (see the box below).
  const email = newEmail().replaceAll("-", "");
  await signUp(page, email);
  await expect(banner(page)).toContainText(email);

  await page.getByRole("link", { name: "My events" }).click();
  await expect(page.getByText("Confirm your email address first")).toBeVisible();
  await expect(page.getByRole("button", { name: "Create event" })).toHaveCount(0);
  // The long address wraps instead of sticking out of its box.
  const box = page.locator("section.empty-state");
  expect(await box.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);

  await page.goto(await linkInEmail(email, "/verify-email"));
  // The token is taken out of the address bar.
  await expect(page).toHaveURL("/verify-email");
  await confirmButton(page).click();
  await expect(page.getByRole("heading", { name: "Your email address is confirmed" })).toBeVisible();

  // No reload anywhere from here: the page knows at once.
  await page.getByRole("link", { name: "Create an event" }).click();
  await expect(banner(page)).toHaveCount(0);
  await page.getByLabel("Title").fill("My first gig");
  await page.getByLabel("Location").fill("Town Hall");
  await page.getByLabel("Starts at").fill(`${new Date().getFullYear() + 1}-06-15T18:30`);
  await page.getByLabel("Seats").fill("10");
  await page.getByRole("button", { name: "Create event" }).click();
  await expect(page).toHaveURL(/\/events\/\d+$/);
  await expect(page.getByRole("heading", { name: "My first gig" })).toBeVisible();
});

test("resending the email makes the first link useless", async ({ page, request }) => {
  const { email } = await createAccount(request);
  const first = await linkInEmail(email, "/verify-email");
  await page.goto("/login");
  await logIn(page, email);

  await banner(page).getByRole("button", { name: "Resend email" }).click();
  await expect(banner(page).getByRole("status")).toContainText(`on its way to ${email}`);
  const second = await linkInEmail(email, "/verify-email", first);

  await page.goto(first);
  await confirmButton(page).click();
  await expect(page.getByRole("heading", { name: "This link doesn't work any more" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Resend email" })).toBeVisible();

  // Only the part after the "#" changes, so the browser doesn't load the page
  // again: the page itself has to notice.
  await page.evaluate((url) => window.location.assign(url), second);
  await confirmButton(page).click();
  await expect(page.getByRole("heading", { name: "Your email address is confirmed" })).toBeVisible();
});

test("the link works logged out, but only once you press the button", async ({ page, request }) => {
  const { email, token } = await createAccount(request);
  const link = await linkInEmail(email, "/verify-email");
  const verified = async () => {
    const res = await request.get("/v1/me", { headers: { Authorization: `Bearer ${token}` } });
    return ((await res.json()) as { emailVerified: boolean }).emailVerified;
  };

  await page.goto(link);
  await expect(confirmButton(page)).toBeVisible();
  // Mail scanners open links too: that alone must not use it up.
  expect(await verified()).toBe(false);
  await confirmButton(page).click();
  await expect(page.getByRole("heading", { name: "Your email address is confirmed" })).toBeVisible();
  expect(await verified()).toBe(true);

  await page.getByRole("main").getByRole("link", { name: "Log in" }).click();
  await logIn(page, email);
  await expect(page.getByRole("button", { name: "Log out" })).toBeVisible();
  // Home, not back to the confirmation page.
  await expect(page).toHaveURL("/");
  await expect(banner(page)).toHaveCount(0);

  // The same email opened once more, out of habit.
  await page.goto(link);
  await confirmButton(page).click();
  await expect(page.getByText("already confirmed")).toBeVisible();
});

// Mail programs open links in a new tab.
test("the banner in the first tab goes away when you come back to it", async ({ page, context, request }) => {
  const { email } = await createAccount(request);
  await page.goto("/login");
  await logIn(page, email);
  await expect(banner(page)).toBeVisible();

  const mailTab = await context.newPage();
  await mailTab.goto(await linkInEmail(email, "/verify-email"));
  await confirmButton(mailTab).click();
  await expect(mailTab.getByRole("heading", { name: "Your email address is confirmed" })).toBeVisible();

  // Playwright's tabs all count as visible, so say that this one is shown again.
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(banner(page)).toHaveCount(0);
});

test("the confirmation page without a token explains what to do", async ({ page }) => {
  await page.goto("/verify-email");

  await expect(page.getByRole("heading", { name: "Open the link from your email" })).toBeVisible();
});
