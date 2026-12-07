/** Named to run last: the accepted (202) case puts the MOCK control plane into its "shutting down" state. */
import { expect, test } from "@playwright/test";
import { openOverview, path, recordApi, recordPageErrors, setScenario, STATUS } from "./helpers.ts";

const WORKER_STOP = "/api/v1/worker/stop";

test.describe("worker shutdown", () => {
  test("the control is separate from the GPU controls and explains the consequences", async ({ page, request }) => {
    await setScenario(request, "stopped");
    const api = recordApi(page);
    await openOverview(page);

    const worker = page.locator("section[aria-labelledby='worker-controls-title']");
    const gpu = page.locator("section[aria-labelledby='gpu-controls-title']");
    await expect(worker.getByTestId("worker-shutdown-open")).toHaveText("Shut down worker");
    await expect(gpu.getByTestId("worker-shutdown-open")).toHaveCount(0);
    await expect(worker.getByTestId("gpu-start")).toHaveCount(0);

    await worker.getByTestId("worker-shutdown-open").click();
    const dialog = page.getByRole("dialog");
    for (const phrase of [
      "stops the EC2 instance",
      "OpenCode",
      "this dashboard",
      "management API",
      "inference gateway",
      "become unavailable",
      "agent sessions will end",
      "./start-worker.sh",
      "repository root",
      "remain intact",
      "EBS charges continue",
    ]) {
      await expect(dialog).toContainText(phrase);
    }
    await expect(dialog).not.toContainText(/force/i);
    await expect(dialog.getByTestId("confirm-submit")).toBeDisabled();
    await dialog.getByTestId("confirm-cancel").click();
    expect(api.mutations()).toEqual([]);
  });

  test("active work makes the worker refuse with 409; the dashboard stays live", async ({ page, request }) => {
    await setScenario(request, "worker_stop_conflict");
    await openOverview(page);
    await page.getByTestId("worker-shutdown-open").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByTestId("confirm-input").fill("STOP-WORKER");

    const [sent] = await Promise.all([
      page.waitForRequest((r) => path(r) === WORKER_STOP && r.method() === "POST"),
      dialog.getByTestId("confirm-submit").click(),
    ]);
    expect(sent.postDataJSON()).toEqual({ confirm: "STOP-WORKER" });
    expect((await sent.response())?.status()).toBe(409);

    await expect(dialog.getByTestId("dialog-error")).toBeVisible();
    await expect(dialog.getByTestId("dialog-error")).not.toBeEmpty();
    await expect(page.getByTestId("worker-offline")).toHaveCount(0);
    await dialog.getByTestId("confirm-cancel").click();

    await expect(page.getByRole("navigation", { name: "Primary" })).toBeVisible();
    await page.getByTestId("refresh-interval").selectOption("5");
    const api = recordApi(page);
    await expect.poll(() => api.count(STATUS), { timeout: 12_000 }).toBeGreaterThanOrEqual(1);
  });

  test("an accepted shutdown shows the terminal message, stops polling and reports no error", async ({ page, request }) => {
    await setScenario(request, "stopped");
    const errors = recordPageErrors(page);
    await openOverview(page);
    await page.getByTestId("refresh-interval").selectOption("5");

    await page.getByTestId("worker-shutdown-open").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByTestId("confirm-input").fill("STOP-WORKER");
    const [sent] = await Promise.all([
      page.waitForRequest((r) => path(r) === WORKER_STOP && r.method() === "POST"),
      dialog.getByTestId("confirm-submit").click(),
    ]);
    expect((await sent.response())?.status()).toBe(202);
    expect(sent.headers()["x-csrf-token"]).toBeTruthy();
    expect(sent.headers()["idempotency-key"]).toBeTruthy();

    const terminal = page.getByTestId("worker-offline");
    await expect(terminal).toContainText("Worker shutting down. Run ./start-worker.sh from the repository root to restart it.");
    await expect(page.getByRole("navigation", { name: "Primary" })).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);

    const api = recordApi(page);
    await page.route("**/api/**", (route) => route.abort("connectionrefused"));
    await page.waitForTimeout(12_000);
    expect(api.requests).toEqual([]);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(terminal).toBeVisible();
    expect(errors).toEqual([]);
  });

  test.afterAll(async ({ request }) => {
    // Leave the mock in its default state for a reused dev server.
    await setScenario(request, "stopped").catch(() => undefined);
  });
});
