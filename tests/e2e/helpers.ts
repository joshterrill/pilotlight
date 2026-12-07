import { expect, type APIRequestContext, type Page, type Request } from "@playwright/test";

export type Scenario = "stopped" | "running_idle" | "running_busy" | "starting" | "stale" | "worker_stop_conflict";

export const STATUS = "/api/v1/status";

export async function setScenario(request: APIRequestContext, name: Scenario): Promise<void> {
  const response = await request.post("/__mock/scenario", { data: { name } });
  expect(response.ok(), `mock scenario ${name}: HTTP ${response.status()}`).toBe(true);
}

export const path = (request: Request) => new URL(request.url()).pathname;
export const isApi = (request: Request) => path(request).startsWith("/api/");

export function recordApi(page: Page) {
  const requests: Request[] = [];
  const inFlight = new Map<string, number>();
  const peak = new Map<string, number>();

  page.on("request", (request) => {
    if (!isApi(request)) return;
    requests.push(request);
    const now = (inFlight.get(path(request)) ?? 0) + 1;
    inFlight.set(path(request), now);
    peak.set(path(request), Math.max(peak.get(path(request)) ?? 0, now));
  });
  const settle = (request: Request) => {
    if (isApi(request)) inFlight.set(path(request), (inFlight.get(path(request)) ?? 1) - 1);
  };
  page.on("requestfinished", settle);
  page.on("requestfailed", settle);

  return {
    requests,
    count: (pathname: string) => requests.filter((r) => path(r) === pathname).length,
    mutations: () => requests.filter((r) => r.method() !== "GET"),
    peak: (pathname: string) => peak.get(pathname) ?? 0,
  };
}

export function recordPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`console: ${message.text()}`);
  });
  return errors;
}

export async function openOverview(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.getByTestId("pill-ec2")).toBeVisible();
}
