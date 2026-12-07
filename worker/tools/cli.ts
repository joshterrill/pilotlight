#!/usr/bin/env bun
import { callTool, enabledTools } from "./registry.ts";

const [name, argument] = process.argv.slice(2);

if (!name || name === "--help" || name === "-h") {
  console.error("usage: lab-tool list | lab-tool <tool> ['<json arguments>' | -]");
  process.exit(2);
}

if (name === "list") {
  console.log(JSON.stringify({ tools: enabledTools().map((tool) => ({ name: tool.name, group: tool.group, description: tool.description })) }));
  process.exit(0);
}

let args: unknown = {};
const raw = argument === "-" ? await Bun.stdin.text() : argument;
if (raw !== undefined && raw.trim() !== "") {
  try {
    args = JSON.parse(raw);
  } catch {
    console.log(JSON.stringify({ ok: false, error: { code: "invalid_argument", message: "Arguments must be one JSON object", retryable: false } }));
    process.exit(1);
  }
}

const outcome = await callTool(name, args);
console.log(JSON.stringify(outcome));
process.exit(outcome.ok ? 0 : 1);
