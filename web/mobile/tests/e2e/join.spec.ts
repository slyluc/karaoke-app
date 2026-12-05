/** D1 — join flow and connection states. */
import { expect, test, type Page } from "@playwright/test";
import { APP_URL, clientId, expectNoHorizontalScroll, openHost, openPhone, type Karaoke } from "./helpers";

function screen(page: Page) {
  return page.getByTestId("screen");
}

test("a link without a token says to scan the QR code", async ({ page }) => {
  await page.goto("/m/");
  await expect(screen(page)).toHaveAttribute("data-screen", "no-token");
  await expect(page.getByRole("heading")).toContainText("Scan the code");
  await expectNoHorizontalScroll(page);
});

test("the site root forwards a join link to the app, keeping the token", async ({ page }) => {
  await page.goto("/?t=dev");
  await expect(page).toHaveURL(/\/m\/\?t=dev$/);
  await expect(screen(page)).toHaveAttribute("data-screen", "join");
});

test("asks for a name, joins, and shows who you are", async ({ page, context }) => {
  await page.goto(APP_URL);
  await expect(screen(page)).toHaveAttribute("data-screen", "join");
  await expectNoHorizontalScroll(page);

  // An empty name is not accepted, and says why.
  await page.getByTestId("join-button").click();
  await expect(page.getByTestId("name-hint")).toContainText("Type a name first");
  await expect(screen(page)).toHaveAttribute("data-screen", "join");

  await page.getByTestId("name-input").fill("  Sam    the Singer ");
  await page.getByTestId("join-button").click();
  await expect(screen(page)).toHaveAttribute("data-screen", "app");
  await expect(page.getByTestId("me-name")).toHaveText("Sam the Singer");

  // The hub gave this singer a colour, and the page uses it.
  const me = await page.evaluate(() => (window as unknown as { __karaoke: Karaoke }).__karaoke.session.me.get());
  expect(me?.clientId).toMatch(/^cli_[0-9a-z]{8}$/);
  expect(me?.color).toMatch(/^#[0-9a-f]{6}$/i);
  const accent = await screen(page).evaluate((element) => getComputedStyle(element).getPropertyValue("--accent").trim());
  expect(accent.toLowerCase()).toBe(me?.color.toLowerCase());

  // No karaoke screen yet: said clearly, and it clears by itself when the host arrives.
  await expect(page.getByTestId("banner-no-host")).toContainText("The karaoke screen is not open yet");
  await expect(page.getByTestId("conn-status")).toHaveAttribute("data-state", "no-host");
  await expectNoHorizontalScroll(page);

  await openHost(context);
  await expect(page.getByTestId("banner-no-host")).toBeHidden();
  await expect(page.getByTestId("conn-status")).toHaveAttribute("data-state", "ready");
  await expect(page.getByTestId("singer")).toContainText("Sam the Singer");
});

test("remembers the name and reuses the same clientId after a reload", async ({ page }) => {
  await page.goto(APP_URL);
  await page.getByTestId("name-input").fill("Mia");
  await page.getByTestId("join-button").click();
  await expect(screen(page)).toHaveAttribute("data-screen", "app");
  const before = await clientId(page);

  await page.reload();
  // Straight back in: no name form.
  await expect(screen(page)).toHaveAttribute("data-screen", "app");
  await expect(page.getByTestId("me-name")).toHaveText("Mia");
  expect(await clientId(page)).toBe(before);
});

test("the name can be changed, keeping the same singer", async ({ browser }) => {
  const { context, page } = await openPhone(browser, "Jo");
  const before = await clientId(page);
  await page.getByTestId("me").click();
  await page.getByTestId("rename-input").fill("Joanna");
  await page.getByTestId("rename-save").click();
  await expect(page.getByTestId("me-name")).toHaveText("Joanna");
  await expect(page.getByTestId("conn-status")).not.toHaveAttribute("data-state", "offline");
  expect(await clientId(page)).toBe(before);
  await context.close();
});

test("steps aside when the same singer opens in another tab, and can take over again", async ({ browser }) => {
  const { context, page: first } = await openPhone(browser, "Ada");
  const id = await clientId(first);

  // Same browser storage, so the second tab joins as the same clientId.
  const second = await context.newPage();
  await second.goto(APP_URL);
  await expect(second.getByTestId("screen")).toHaveAttribute("data-screen", "app");
  expect(await clientId(second)).toBe(id);

  await expect(first.getByTestId("screen")).toHaveAttribute("data-screen", "replaced");
  await expect(first.getByRole("heading")).toContainText("another tab");
  await expectNoHorizontalScroll(first);

  await first.getByTestId("take-over").click();
  await expect(first.getByTestId("screen")).toHaveAttribute("data-screen", "app");
  await expect(second.getByTestId("screen")).toHaveAttribute("data-screen", "replaced");
  await context.close();
});

test("shows reconnecting when the connection drops, and gets back in by itself", async ({ browser }) => {
  const { context, page } = await openPhone(browser, "Kai");
  const id = await clientId(page);
  await page.evaluate(() => (window as unknown as { __karaoke: Karaoke }).__karaoke.session.debugDropSocket());
  await expect(page.getByTestId("banner-reconnecting")).toBeVisible();
  await expect(page.getByTestId("conn-status")).toHaveAttribute("data-state", "offline");
  await expectNoHorizontalScroll(page);
  // Back by itself, as the same singer.
  await expect(page.getByTestId("banner-reconnecting")).toBeHidden({ timeout: 15_000 });
  expect(await clientId(page)).toBe(id);
  await context.close();
});

test("explains what to check when the karaoke computer cannot be reached", async ({ browser }) => {
  const { context, page } = await openPhone(browser, null, "&debug=unreachable");
  await page.getByTestId("name-input").fill("Lee");
  await page.getByTestId("join-button").click();
  await expect(screen(page)).toHaveAttribute("data-screen", "connecting");
  await expect(screen(page)).toHaveAttribute("data-screen", "unreachable", { timeout: 15_000 });
  await expect(page.getByRole("heading")).toContainText("Cannot reach the karaoke computer");
  await expect(page.getByTestId("setup-link")).toHaveAttribute("href", "http://127.0.0.1:8080/setup");
  await expectNoHorizontalScroll(page);
  await context.close();
});

test("says so when the join link is no longer accepted", async ({ browser }) => {
  const { context, page } = await openPhone(browser, null, "&debug=expired");
  await page.getByTestId("name-input").fill("Lee");
  await page.getByTestId("join-button").click();
  await expect(screen(page)).toHaveAttribute("data-screen", "expired");
  await expect(page.getByRole("heading")).toContainText("no longer works");
  await context.close();
});
