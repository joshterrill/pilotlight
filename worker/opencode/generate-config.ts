#!/usr/bin/env bun
import { dirname, join } from "node:path";
import { browserMcpCommand } from "../tools/browser/config.ts";
import { TOOLS } from "../tools/registry.ts";
// Static imports so the generator still works when bundled into a single file for a release.
import template from "./config.template.json";
import deep from "./profiles/deep.json";
import fast from "./profiles/fast.json";
import research from "./profiles/research.json";
import sandbox from "./profiles/sandbox.json";
import trusted from "./profiles/trusted.json";

export type ReasoningLevel = "off" | "low" | "medium" | "high";

export interface ModelInput {
  profile_id: string;
  name: string;
  context_limit_tokens: number;
  output_limit_tokens: number;
  /** true = verified by self-test. null and false are both "do not advertise". */
  capabilities: { tools: boolean | null; reasoning: boolean | null; images: boolean | null };
  reasoning_controls?: Partial<Record<ReasoningLevel, Record<string, unknown>>>;
}

export interface GenerateInput {
  workspace: string;
  permissionProfile: "sandbox" | "trusted";
  taskProfile: "fast" | "research" | "deep";
  /** Gateway as seen by the OpenCode process: host loopback, or the sandbox-side address in a container. */
  gatewayBaseUrl: string;
  /** Absolute path of worker/tools as seen by the OpenCode process. */
  toolsDir: string;
  model: ModelInput;
  dataRoot?: string;
  mcpCommand?: string[];
  timeouts?: { headerMs?: number; chunkMs?: number };
}

interface Rule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}
interface PermissionProfile {
  id: string;
  browser_allowed: boolean;
  mcp_tool_effects: Record<string, Rule["effect"]>;
  denied_paths: string[];
  permissions: Rule[];
}
interface TaskProfile {
  id: string;
  reasoning: ReasoningLevel;
  output_tokens_max: number;
  tool_groups: string[];
  browser: boolean;
  budget: { max_tool_calls: number; max_generated_tokens: number; max_active_minutes: number };
}

export interface GenerateMeta {
  workspace: string;
  model: string;
  permission_profile: string;
  task_profile: string;
  /** Enforced by the session wrapper and gateway, not by OpenCode. */
  budget: TaskProfile["budget"];
  reasoning: { level: ReasoningLevel; control: "emitted" | "not_emitted"; reason?: string };
  tool_groups: string[];
  browser: boolean;
}
export interface GenerateOutput {
  config: Record<string, unknown>;
  meta: GenerateMeta;
}

const PERMISSION_PROFILES = { sandbox, trusted } as unknown as Record<string, PermissionProfile>;
const TASK_PROFILES = { fast, research, deep } as unknown as Record<string, TaskProfile>;

function fail(message: string): never {
  throw new Error(message);
}

function absolutePath(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.startsWith("/") || value.split("/").includes("..")) fail(`${name} must be an absolute path without ".."`);
  return value.replace(/\/+$/, "") || "/";
}

function positiveInt(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) fail(`${name} must be a positive integer`);
  return value;
}

export function generateConfig(input: GenerateInput): GenerateOutput {
  if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(String(input.workspace))) fail("workspace must match ^[a-z0-9][a-z0-9-]{1,39}$");
  const permission = PERMISSION_PROFILES[input.permissionProfile] ?? fail("permissionProfile must be sandbox or trusted");
  const task = TASK_PROFILES[input.taskProfile] ?? fail("taskProfile must be fast, research or deep");
  const toolsDir = absolutePath(input.toolsDir, "toolsDir");
  const dataRoot = absolutePath(input.dataRoot ?? "/srv/lab", "dataRoot");
  let gateway: URL;
  try {
    gateway = new URL(input.gatewayBaseUrl);
  } catch {
    fail("gatewayBaseUrl must be an http(s) URL");
  }
  if (gateway.protocol !== "http:" && gateway.protocol !== "https:") fail("gatewayBaseUrl must be an http(s) URL");

  const model = input.model;
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(String(model?.profile_id))) fail("model.profile_id must match ^[a-z0-9][a-z0-9-]{0,63}$");
  if (typeof model.name !== "string" || !model.name || model.name.length > 120) fail("model.name must be 1-120 characters");
  const context = positiveInt(model.context_limit_tokens, "model.context_limit_tokens");
  const verifiedOutput = positiveInt(model.output_limit_tokens, "model.output_limit_tokens");
  if (verifiedOutput >= context) fail("model.output_limit_tokens must be smaller than model.context_limit_tokens");

  const mcpCommand = input.mcpCommand ?? ["bun", `${toolsDir}/mcp-server.ts`];
  if (!Array.isArray(mcpCommand) || mcpCommand.length === 0 || !mcpCommand.every((part) => typeof part === "string" && part.length > 0)) {
    fail("mcpCommand must be a non-empty array of strings");
  }
  const config = structuredClone(template) as Record<string, unknown>;
  const modelRef = `lab/${model.profile_id}`;
  const output = Math.min(verifiedOutput, task.output_tokens_max);
  const workspaceDir = `${dataRoot}/workspaces/${input.workspace}`;

  const control = model.reasoning_controls?.[task.reasoning];
  const hasControl = control !== undefined && typeof control === "object" && Object.keys(control).length > 0;
  const reasoning: GenerateMeta["reasoning"] =
    model.capabilities.reasoning !== true
      ? { level: task.reasoning, control: "not_emitted", reason: "model reasoning capability is not verified" }
      : !hasControl
        ? { level: task.reasoning, control: "not_emitted", reason: `no verified reasoning control for level ${task.reasoning} in the model profile` }
        : { level: task.reasoning, control: "emitted" };

  const provider = (config.providers as Record<string, Record<string, unknown>>).lab ?? fail("template is missing providers.lab");
  const settings = provider.settings as Record<string, unknown>;
  settings.baseURL = input.gatewayBaseUrl;
  if (input.timeouts?.headerMs !== undefined) settings.headerTimeout = positiveInt(input.timeouts.headerMs, "timeouts.headerMs");
  if (input.timeouts?.chunkMs !== undefined) settings.chunkTimeout = positiveInt(input.timeouts.chunkMs, "timeouts.chunkMs");
  provider.models = {
    [model.profile_id]: {
      name: model.name,
      limit: { context, input: context - output, output },
      capabilities: {
        tools: model.capabilities.tools === true,
        input: model.capabilities.images === true ? ["text", "image"] : ["text"],
        output: ["text"],
        reasoning: { supported: model.capabilities.reasoning === true },
      },
      ...(reasoning.control === "emitted" ? { body: control } : {}),
    },
  };

  config.model = modelRef;
  // Compaction summaries must use the same local model; there is no other provider to fall back to.
  config.agents = { compaction: { model: modelRef } };
  config.instructions = [join(dirname(toolsDir), "opencode", "AGENTS.md")];
  const compaction = config.compaction as { keep: { tokens: number } };
  compaction.keep.tokens = Math.min(compaction.keep.tokens, Math.floor(context / 4));

  const browser = permission.browser_allowed && task.browser;
  (config.mcp as { servers: Record<string, unknown> }).servers = {
    lab: {
      type: "local",
      command: mcpCommand,
      environment: {
        LAB_WORKSPACE: input.workspace,
        LAB_WORKSPACE_DIR: workspaceDir,
        LAB_KNOWLEDGE_DIR: `${dataRoot}/knowledge/${input.workspace}`,
        LAB_CACHE_DIR: `${dataRoot}/cache/${input.workspace}`,
        LAB_TOOL_GROUPS: task.tool_groups.join(","),
        // By reference: resolved from the session environment at start, never written into this file.
        LAB_INFERENCE_TOKEN: "{env:LAB_INFERENCE_TOKEN}",
        LAB_SEARXNG_URL: "{env:LAB_SEARXNG_URL}",
        LAB_SEARCH_PROVIDER: "{env:LAB_SEARCH_PROVIDER}",
        LAB_FETCH_ALLOW_HOSTS: "{env:LAB_FETCH_ALLOW_HOSTS}",
        TAVILY_API_KEY: "{env:TAVILY_API_KEY}",
        EXA_API_KEY: "{env:EXA_API_KEY}",
      },
    },
    ...(browser ? { browser: { type: "local", command: browserMcpCommand({ outputDir: `${workspaceDir}/artifacts/browser` }) } } : {}),
  };

  // Order matters: OpenCode applies the last matching rule, so path denials and tool rules follow the
  // profile's broad rules.
  const pathDenials: Rule[] = permission.denied_paths.flatMap((path) =>
    ["read", "edit", "external_directory"].flatMap((action) => [`${path}/*`, `${path}/**`].map((resource) => ({ action, resource, effect: "deny" as const }))),
  );
  const toolRules: Rule[] = TOOLS.filter((tool) => task.tool_groups.includes(tool.group)).map((tool) => ({
    action: `lab_${tool.name}`,
    resource: "*",
    effect: permission.mcp_tool_effects[tool.name] ?? permission.mcp_tool_effects.default ?? "ask",
  }));
  config.permissions = [...permission.permissions, ...pathDenials, ...toolRules];

  return {
    config,
    meta: {
      workspace: input.workspace,
      model: modelRef,
      permission_profile: permission.id,
      task_profile: task.id,
      budget: task.budget,
      reasoning,
      tool_groups: task.tool_groups,
      browser,
    },
  };
}

if (import.meta.main) {
  try {
    const result = generateConfig(JSON.parse(await Bun.stdin.text()) as GenerateInput);
    console.log(JSON.stringify(process.argv.includes("--meta") ? result : result.config, null, 2));
  } catch (error) {
    console.error(`generate-config: ${(error as Error).message}`);
    process.exit(1);
  }
}
