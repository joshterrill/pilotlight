import { expect, test } from "@playwright/test";
import { openOverview, path, recordApi, setScenario } from "./helpers.ts";

const START = "/api/v1/gpu/start";
const STOP = "/api/v1/gpu/stop";

test.describe("GPU lifecycle controls", () => {
  test("start is confirmed with a cost warning; cancelling sends nothing", async ({ page, request }) => {
    await setScenario(request, "stopped");
    const api = recordApi(page);
    await openOverview(page);

    await page.getByTestId("gpu-start").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("compute charges");
    await dialog.getByTestId("confirm-cancel").click();
    await expect(dialog).toHaveCount(0);
    expect(api.mutations()).toEqual([]);
  });

  test("confirming start posts once with the cost acknowledgement, CSRF token and idempotency key", async ({ page, request }) => {
    await setScenario(request, "stopped");
    await openOverview(page);
    await page.getByTestId("gpu-start").click();

    const [sent] = await Promise.all([
      page.waitForRequest((r) => path(r) === START && r.method() === "POST"),
      page.getByRole("dialog").getByTestId("confirm-submit").click(),
    ]);
    expect(sent.postDataJSON()).toEqual({ confirm_cost: true });
    expect(sent.headers()["x-csrf-token"]).toBeTruthy();
    expect(sent.headers()["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
    const response = await sent.response();
    expect(response?.status()).toBe(202);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByTestId("gpu-start")).toBeDisabled();
  });

  test("graceful stop explains draining and posts no force flag", async ({ page, request }) => {
    await setScenario(request, "running_idle");
    await openOverview(page);
    await page.getByTestId("gpu-stop").click();
    await expect(page.getByRole("dialog")).toContainText("drain");

    const [sent] = await Promise.all([
      page.waitForRequest((r) => path(r) === STOP && r.method() === "POST"),
      page.getByRole("dialog").getByTestId("confirm-submit").click(),
    ]);
    expect(sent.postDataJSON()).toEqual({});
    expect((await sent.response())?.status()).toBe(202);
  });

  test("force stop is a separate action that needs the typed phrase", async ({ page, request }) => {
    await setScenario(request, "running_busy");
    const api = recordApi(page);
    await openOverview(page);

    await page.getByText("Emergency: force stop").click();
    await page.getByTestId("gpu-force-stop").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("cancels");
    await expect(dialog.getByTestId("confirm-submit")).toBeDisabled();
    await dialog.getByTestId("confirm-input").fill("force-stop-gpu");
    await expect(dialog.getByTestId("confirm-submit")).toBeDisabled();
    expect(api.mutations()).toEqual([]);

    await dialog.getByTestId("confirm-input").fill("FORCE-STOP-GPU");
    const [sent] = await Promise.all([
      page.waitForRequest((r) => path(r) === STOP && r.method() === "POST"),
      dialog.getByTestId("confirm-submit").click(),
    ]);
    expect(sent.postDataJSON()).toEqual({ force: true, confirm: "FORCE-STOP-GPU" });
  });

  test("keep-alive is offered only as a finite duration", async ({ page, request }) => {
    await setScenario(request, "running_idle");
    await openOverview(page);
    await page.getByTestId("keep-alive-open").click();
    const dialog = page.getByRole("dialog");
    const durations = await dialog.getByTestId("keep-alive-duration").locator("option").evaluateAll((os) => os.map((o) => Number((o as HTMLOptionElement).value)));
    expect(durations.length).toBeGreaterThan(0);
    expect(durations.every((d) => d >= 60 && d <= 3600)).toBe(true);
    await expect(dialog.getByTestId("confirm-submit")).toBeDisabled();
    await dialog.getByTestId("confirm-cancel").click();
  });
});

test.describe("keyboard access", () => {
  test("primary controls are reachable and operable from the keyboard", async ({ page, request }) => {
    await setScenario(request, "stopped");
    await openOverview(page);

    const reached = new Set<string>();
    for (let i = 0; i < 60; i++) {
      await page.keyboard.press("Tab");
      const id = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        return el?.dataset.testid ?? el?.textContent?.trim().slice(0, 40) ?? "";
      });
      reached.add(id);
    }
    for (const expected of ["Skip to content", "refresh-interval", "refresh-now", "Overview", "Models", "Settings", "gpu-start", "worker-shutdown-open", "metric-window"]) {
      expect([...reached], `tab order should reach ${expected}`).toContain(expected);
    }

    const api = recordApi(page);
    await page.getByTestId("gpu-start").focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    for (let i = 0; i < 6; i++) await page.keyboard.press("Tab");
    expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    expect(api.mutations()).toEqual([]);
  });

  test("model tabs switch with the arrow keys", async ({ page, request }) => {
    await setScenario(request, "stopped");
    await page.goto("/#/models");
    const installed = page.getByRole("tab", { name: "Installed" });
    await expect(installed).toHaveAttribute("aria-selected", "true");
    await installed.focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("tab", { name: "Discover" })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("discover-q")).toBeVisible();
  });
});
