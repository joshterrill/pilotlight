/**
 * Run from the dashboard package, which owns the Playwright dependency:
 *   cd apps/dashboard && bun run build && bun x playwright install chromium   # once
 *   BUN="$(command -v bun)" bun x playwright test -c ../../tests/e2e/playwright.config.ts
 */
import { defineConfig, devices } from "@playwright/test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const bun = process.env.BUN ?? "bun";

export const BASE_URL = "http://127.0.0.1:8080";

export default defineConfig({
  testDir: ".",
  // Not *.spec.ts / *.test.ts: those names are also collected by `bun test`, which cannot run browser specs.
  testMatch: "**/*.e2e.ts",
  // One shared mock control plane holds mutable scenario state, so specs run serially in file order.
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,
  reporter: [["list"]],
  outputDir: `${repo}test-results`,
  timeout: 60_000,
  use: { baseURL: BASE_URL, trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: `"${bun}" run "${repo}apps/control-plane/src/main.ts"`,
    env: { LAB_MODE: "mock", LAB_DASHBOARD_DIR: `${repo}apps/dashboard/dist` },
    url: `${BASE_URL}/api/v1/status`,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
    stdout: "pipe",
    stderr: "pipe",
  },
});
