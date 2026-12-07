#!/usr/bin/env bun
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { TOOLS_VERSION, callTool, enabledTools } from "./registry.ts";

export function createServer(processEnv: Record<string, string | undefined> = process.env): McpServer {
  const server = new McpServer({ name: "lab-tools", version: TOOLS_VERSION });
  for (const tool of enabledTools(processEnv)) {
    server.registerTool(tool.name, { description: tool.description, inputSchema: tool.input }, async (args: unknown) => {
      const outcome = await callTool(tool.name, args, processEnv);
      return { content: [{ type: "text" as const, text: JSON.stringify(outcome) }], isError: !outcome.ok };
    });
  }
  return server;
}

if (import.meta.main) {
  await createServer().connect(new StdioServerTransport());
}
