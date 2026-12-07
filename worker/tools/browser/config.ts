/**
 * Flags below were checked against `playwright-mcp --help` for the version named here (2026-12-06).
 * The sandbox image installs exactly this version (build arg PLAYWRIGHT_MCP_VERSION).
 */
export const PLAYWRIGHT_MCP_VERSION = "0.0.86";
export const CHROMIUM_PATH = "/usr/local/bin/lab-chromium";

export function browserMcpCommand(options: { outputDir: string }): string[] {
  return [
    "playwright-mcp",
    "--headless",
    // Profile kept in memory only: no operator cookies in, nothing persisted out.
    "--isolated",
    // Chromium's own sandbox needs privileges the container deliberately drops; the container is the sandbox.
    "--no-sandbox",
    // Pages must not be able to register tools for the agent.
    "--no-webmcp",
    "--block-service-workers",
    "--image-responses",
    "omit",
    "--output-dir",
    options.outputDir,
    "--timeout-navigation",
    "30000",
    "--executable-path",
    CHROMIUM_PATH,
  ];
}
