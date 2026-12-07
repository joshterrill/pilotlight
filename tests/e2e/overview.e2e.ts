import { expect, test } from "@playwright/test";
import { openOverview, recordApi, recordPageErrors, setScenario } from "./helpers.ts";

test.describe("overview against the mock control plane", () => {
  test("mock data is labelled with a persistent banner", async ({ page, request }) => {
    await setScenario(request, "stopped");
    await openOverview(page);
    await expect(page.getByTestId("mock-banner")).toContainText("MOCK DATA — local development");
    await page.getByRole("link", { name: "Jobs" }).click();
    await expect(page.getByTestId("mock-banner")).toBeVisible();
  });

  test("a stopped GPU is shown as stopped, with cached metrics and no countdown", async ({ page, request }) => {
    await setScenario(request, "stopped");
    await openOverview(page);
    await expect(page.getByTestId("pill-ec2")).toContainText("stopped");
    await expect(page.getByTestId("pill-service")).toContainText("offline");
    await expect(page.getByTestId("loaded-model")).toHaveText("None");
    await expect(page.getByTestId("desired-model")).toBeVisible();
    await expect(page.getByTestId("last-loaded-model")).toBeVisible();
    await expect(page.getByTestId("idle-countdown")).toHaveCount(0);
    await expect(page.getByTestId("idle-reason")).toHaveText("instance stopped");
    await expect(page.getByTestId("metrics-source")).toContainText("Cached history");
    await expect(page.getByTestId("metrics-source")).not.toContainText("Live");
    await expect(page.getByTestId("gpu-start")).toBeEnabled();
    await expect(page.getByTestId("gpu-stop")).toBeDisabled();
    await expect(page.getByTestId("gpu-stop-reason")).toContainText("not running");
  });

  test("a running idle GPU counts down locally and never sends anything at or before expiry", async ({ page, request }) => {
    await setScenario(request, "running_idle");
    const api = recordApi(page);
    await openOverview(page);
    const countdown = page.getByTestId("idle-countdown");
    await expect(countdown).toBeVisible();
    const first = await countdown.textContent();
    await expect(countdown).not.toHaveText(first ?? "", { timeout: 5_000 });
    await expect(page.getByTestId("metrics-source")).toHaveText("Live");
    expect(api.mutations()).toEqual([]);
  });

  test("busy work is shown as the reason the GPU stays up, without a countdown", async ({ page, request }) => {
    await setScenario(request, "running_busy");
    await openOverview(page);
    await expect(page.getByTestId("idle-countdown")).toHaveCount(0);
    await expect(page.getByTestId("idle-reason")).not.toHaveText("idle");
  });

  test("a start in progress shows its real phase and elapsed time, never a percentage", async ({ page, request }) => {
    await setScenario(request, "starting");
    await openOverview(page);
    const progress = page.getByTestId("wake-progress");
    await expect(progress).toBeVisible();
    await expect(progress).toContainText("elapsed");
    await expect(progress).not.toContainText("%");
    await expect(progress.locator("progress")).toHaveCount(0);
    await expect(page.getByTestId("gpu-start")).toBeDisabled();
  });

  test("stale observations are marked stale instead of being presented as current", async ({ page, request }) => {
    await setScenario(request, "stale");
    await openOverview(page);
    await expect(page.getByTestId("metrics-source")).not.toHaveText("Live");
    await expect(page.getByText(/stale/i).first()).toBeVisible();
  });

  test("every page renders from local assets only, without console errors", async ({ page, request, baseURL }) => {
    await setScenario(request, "stopped");
    const errors = recordPageErrors(page);
    const foreign: string[] = [];
    page.on("request", (r) => {
      if (!r.url().startsWith(baseURL ?? "") && !r.url().startsWith("data:") && !r.url().startsWith("blob:")) foreign.push(r.url());
    });

    await openOverview(page);
    for (const name of ["Models", "Jobs", "Benchmarks", "Logs", "Workspaces", "Settings", "Overview"]) {
      await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name, exact: true }).click();
      await expect(page.getByRole("heading", { level: 1, name, includeHidden: true })).toHaveCount(1);
    }
    expect(foreign).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("the theme and time display toggles work and persist", async ({ page, request }) => {
    await setScenario(request, "stopped");
    await openOverview(page);
    const html = page.locator("html");
    const wasDark = await html.evaluate((el) => el.classList.contains("dark"));
    await page.getByTestId("theme-toggle").click();
    await expect(html).toHaveClass(wasDark ? /^(?!.*\bdark\b)/ : /\bdark\b/);
    await page.getByTestId("time-mode").click();
    await expect(page.getByTestId("time-mode")).toContainText("local");
    await page.reload();
    await expect(page.getByTestId("time-mode")).toContainText("local");
    await expect(html).toHaveClass(wasDark ? /^(?!.*\bdark\b)/ : /\bdark\b/);
  });
});
