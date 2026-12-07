import { expect, test } from "@playwright/test";
import { openOverview, recordApi, setScenario, STATUS } from "./helpers.ts";

test.describe("refresh interval and polling", () => {
  test.beforeEach(async ({ request }) => {
    await setScenario(request, "running_idle");
  });

  test("offers exactly 5, 15, 30 and 60 seconds and defaults to 15", async ({ page }) => {
    await openOverview(page);
    const select = page.getByTestId("refresh-interval");
    await expect(select.locator("option")).toHaveCount(4);
    expect(await select.locator("option").evaluateAll((options) => options.map((o) => (o as HTMLOptionElement).value))).toEqual(["5", "15", "30", "60"]);
    await expect(select).toHaveValue("15");
  });

  test("the chosen interval is used and survives a reload", async ({ page }) => {
    await openOverview(page);
    await page.getByTestId("refresh-interval").selectOption("5");
    expect(await page.evaluate(() => localStorage.getItem("lab.refreshSeconds"))).toBe("5");

    await page.reload();
    await expect(page.getByTestId("refresh-interval")).toHaveValue("5");

    const api = recordApi(page);
    await page.waitForTimeout(11_500);
    expect(api.count(STATUS)).toBeGreaterThanOrEqual(2);
    expect(api.count(STATUS)).toBeLessThanOrEqual(3);
  });

  test("switching to a longer interval cancels the faster timer", async ({ page }) => {
    await openOverview(page);
    await page.getByTestId("refresh-interval").selectOption("5");
    await page.getByTestId("refresh-interval").selectOption("60");
    await page.waitForTimeout(1_000);

    const api = recordApi(page);
    await page.waitForTimeout(12_000);
    expect(api.count(STATUS)).toBe(0);
    await expect(page.getByTestId("refresh-interval")).toHaveValue("60");
  });

  test("each option can be selected and stored", async ({ page }) => {
    await openOverview(page);
    for (const seconds of ["5", "15", "30", "60"]) {
      await page.getByTestId("refresh-interval").selectOption(seconds);
      await expect(page.getByTestId("refresh-interval")).toHaveValue(seconds);
      expect(await page.evaluate(() => localStorage.getItem("lab.refreshSeconds"))).toBe(seconds);
    }
  });

  test("polls never overlap, even with slow responses and repeated manual refresh", async ({ page }) => {
    await openOverview(page);
    await page.getByTestId("refresh-interval").selectOption("5");
    await page.waitForTimeout(1_000);

    await page.route(`**${STATUS}`, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 6_500));
      await route.continue();
    });
    const api = recordApi(page);
    for (let i = 0; i < 6; i++) {
      await page.getByTestId("refresh-now").click();
      await page.waitForTimeout(300);
    }
    await page.waitForTimeout(16_000);

    expect(api.peak(STATUS)).toBe(1);
    expect(api.count(STATUS)).toBeGreaterThanOrEqual(2);
    expect(api.mutations()).toEqual([]);
  });

  test("manual refresh fetches immediately and updates the timestamp", async ({ page }) => {
    await openOverview(page);
    await page.getByTestId("refresh-interval").selectOption("60");
    await page.waitForTimeout(500);
    const api = recordApi(page);
    await page.getByTestId("refresh-now").click();
    await expect.poll(() => api.count(STATUS)).toBe(1);
    await expect(page.getByTestId("last-updated")).toContainText("Updated");
  });

  test("a second tab does not change the idle countdown or send mutations", async ({ page, context }) => {
    await openOverview(page);
    const other = await context.newPage();
    const api = recordApi(other);
    await other.goto("/");
    await expect(other.getByTestId("idle-countdown")).toBeVisible();
    await other.waitForTimeout(3_000);
    expect(api.mutations()).toEqual([]);
    await expect(page.getByTestId("idle-countdown")).toBeVisible();
    await other.close();
  });

  test("polling pauses while the tab is hidden and resumes when it is shown", async ({ page }) => {
    await openOverview(page);
    await page.getByTestId("refresh-interval").selectOption("5");
    await page.waitForTimeout(500);

    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    // Let any poll that was already scheduled observe the hidden state.
    await page.waitForTimeout(6_000);
    const api = recordApi(page);
    await page.waitForTimeout(11_000);
    expect(api.count(STATUS)).toBe(0);

    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect.poll(() => api.count(STATUS)).toBeGreaterThanOrEqual(1);
  });
});
