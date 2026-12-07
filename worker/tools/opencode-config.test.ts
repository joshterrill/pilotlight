/**
 * Tests for worker/opencode/generate-config.ts live here because the JSON Schema validator (ajv) is a
 * dev dependency of this package.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { type GenerateInput, generateConfig } from "../opencode/generate-config.ts";
import { TOOLS } from "./registry.ts";

const OPENCODE_DIR = join(import.meta.dir, "..", "opencode");
const schema = JSON.parse(readFileSync(join(OPENCODE_DIR, "schema", "config.schema.json"), "utf8"));
const ajv = new Ajv2020({ strict: false, allErrors: true });
// The schema points at models.dev for three deprecated V1 keys (small_model, command.model, V1 agent.model).
// Generated configs never contain those keys (asserted below), so a stand-in keeps the test offline.
ajv.addSchema({ $id: "https://models.dev/model-schema.json", $defs: { Model: { type: "string" } } });
const validate = ajv.compile(schema);

const PERMISSION_PROFILES = ["sandbox", "trusted"] as const;
const TASK_PROFILES = ["fast", "research", "deep"] as const;
const V1_TOP_LEVEL = ["provider", "permission", "small_model", "disabled_providers", "enabled_providers", "autoupdate", "autoshare", "tools", "agent", "mode", "command", "plugin", "snapshot"];

function input(overrides: Partial<GenerateInput> = {}): GenerateInput {
  return {
    workspace: "demo",
    permissionProfile: "sandbox",
    taskProfile: "research",
    gatewayBaseUrl: "http://127.0.0.1:8787/v1",
    toolsDir: "/opt/lab/current/worker/tools",
    model: {
      profile_id: "qwen-flash-primary",
      name: "Qwen Flash Next (private)",
      context_limit_tokens: 32768,
      output_limit_tokens: 8192,
      capabilities: { tools: true, reasoning: null, images: null },
    },
    ...overrides,
  };
}

type Rule = { action: string; resource: string; effect: string };
/** OpenCode semantics: the last matching rule wins. Only exact and `*` patterns are needed here. */
function effectOf(rules: Rule[], action: string, resource: string): string | undefined {
  return rules.filter((r) => (r.action === action || r.action === "*") && (r.resource === resource || r.resource === "*")).at(-1)?.effect;
}

test("the vendored schema actually constrains configs", () => {
  expect(validate({ $schema: "https://opencode.ai/config.json", bogus_key: 1 })).toBe(false);
  expect(validate({ providers: { lab: { options: { baseURL: "x" } } } })).toBe(false);
  expect(validate({ permissions: [{ action: "shell", resource: "*", effect: "maybe" }] })).toBe(false);
});

describe("every profile combination", () => {
  for (const permissionProfile of PERMISSION_PROFILES) {
    for (const taskProfile of TASK_PROFILES) {
      for (const capability of [true, false, null]) {
        test(`${permissionProfile}/${taskProfile}/capabilities=${capability} validates against the OpenCode V2 schema`, () => {
          const model = { ...input().model, capabilities: { tools: capability, reasoning: capability, images: capability }, reasoning_controls: { low: { reasoning_effort: "low" }, medium: { reasoning_effort: "medium" }, high: { reasoning_effort: "xhigh" } } };
          const { config } = generateConfig(input({ permissionProfile, taskProfile, model }));
          const valid = validate(config);
          expect(validate.errors ?? []).toEqual([]);
          expect(valid).toBe(true);

          for (const key of V1_TOP_LEVEL) expect(config).not.toHaveProperty(key);
          const provider = (config.providers as Record<string, Record<string, unknown>>).lab ?? {};
          for (const key of ["npm", "options", "api", "id"]) expect(provider).not.toHaveProperty(key);
          const modelEntry = (provider.models as Record<string, Record<string, unknown>>)["qwen-flash-primary"] ?? {};
          for (const key of ["tool_call", "attachment", "reasoning", "id", "release_date"]) expect(modelEntry).not.toHaveProperty(key);
          expect(JSON.stringify(config)).not.toContain("{{");
        });
      }
    }
  }
});

describe("provider lock-down", () => {
  const { config } = generateConfig(input());

  test("only the lab provider exists and every other provider is denied by policy", () => {
    expect(Object.keys(config.providers as object)).toEqual(["lab"]);
    const policies = config.policies as Rule[];
    const providerRules = policies.filter((p) => p.action === "provider.use");
    expect(providerRules[0]).toEqual({ action: "provider.use", resource: "*", effect: "deny" });
    expect(providerRules.filter((p) => p.effect === "allow")).toEqual([{ action: "provider.use", resource: "lab", effect: "allow" }]);
    expect(effectOf(policies, "provider.use", "anthropic")).toBe("deny");
    expect(effectOf(policies, "provider.use", "openai")).toBe("deny");
    expect(effectOf(policies, "provider.use", "lab")).toBe("allow");
  });

  test("default and compaction models are the local model; updates, sharing and hosted web search are off", () => {
    expect(config.model).toBe("lab/qwen-flash-primary");
    expect(config.agents).toEqual({ compaction: { model: "lab/qwen-flash-primary" } });
    expect(config).toMatchObject({ update: "disable", share: "disabled", websearch: false });
  });

  test("the provider is the documented OpenAI-compatible package pointed at the gateway, with the token from the environment only", () => {
    const provider = (config.providers as Record<string, Record<string, unknown>>).lab ?? {};
    expect(provider.package).toBe("@opencode/ai/providers/openai-compatible");
    expect(provider.env).toEqual(["LAB_INFERENCE_TOKEN"]);
    expect(provider.settings).toMatchObject({ baseURL: "http://127.0.0.1:8787/v1" });
    expect(provider.settings).not.toHaveProperty("apiKey");
    const settings = provider.settings as { headerTimeout: number; chunkTimeout: number };
    expect(settings.headerTimeout).toBeGreaterThanOrEqual(20 * 60 * 1000);
    expect(settings.chunkTimeout).toBeGreaterThanOrEqual(15 * 60 * 1000);
    const custom = generateConfig(input({ gatewayBaseUrl: "http://lab-gateway:8787/v1", timeouts: { headerMs: 3_600_000, chunkMs: 1_200_000 } })).config;
    expect((custom.providers as Record<string, { settings: unknown }>).lab?.settings).toEqual({ baseURL: "http://lab-gateway:8787/v1", headerTimeout: 3_600_000, chunkTimeout: 1_200_000 });
  });
});

describe("model limits and capabilities", () => {
  const modelOf = (config: Record<string, unknown>) => (config.providers as Record<string, { models: Record<string, Record<string, unknown>> }>).lab?.models["qwen-flash-primary"] ?? {};

  test("limits come from the verified profile and reserve the output budget", () => {
    const { config } = generateConfig(input());
    expect(modelOf(config).limit).toEqual({ context: 32768, input: 24576, output: 8192 });
    expect((config.compaction as { keep: { tokens: number } }).keep.tokens).toBe(8192);
  });

  test("the task profile can lower the output limit but never raise it above the verified one", () => {
    const big = { ...input().model, context_limit_tokens: 131072, output_limit_tokens: 16384 };
    expect(modelOf(generateConfig(input({ model: big, taskProfile: "fast" })).config).limit).toEqual({ context: 131072, input: 122880, output: 8192 });
    expect(modelOf(generateConfig(input({ model: big, taskProfile: "deep" })).config).limit).toEqual({ context: 131072, input: 114688, output: 16384 });
    expect(modelOf(generateConfig(input({ taskProfile: "deep" })).config).limit).toMatchObject({ output: 8192 });
  });

  test("capabilities are advertised only when verified true", () => {
    for (const unverified of [null, false]) {
      const { config } = generateConfig(input({ model: { ...input().model, capabilities: { tools: unverified, reasoning: unverified, images: unverified } } }));
      expect(modelOf(config).capabilities).toEqual({ tools: false, input: ["text"], output: ["text"], reasoning: { supported: false } });
    }
    const verified = generateConfig(input({ model: { ...input().model, capabilities: { tools: true, reasoning: true, images: true } } })).config;
    expect(modelOf(verified).capabilities).toEqual({ tools: true, input: ["text", "image"], output: ["text"], reasoning: { supported: true } });
  });

  test("a reasoning control is emitted only for a verified capability with a profile-supplied control, and the metadata says which", () => {
    const controls = { low: { reasoning_effort: "low" }, high: { reasoning_effort: "xhigh" } };
    const base = input().model;

    const emitted = generateConfig(input({ taskProfile: "fast", model: { ...base, capabilities: { tools: true, reasoning: true, images: null }, reasoning_controls: controls } }));
    expect(modelOf(emitted.config).body).toEqual({ reasoning_effort: "low" });
    expect(emitted.meta.reasoning).toMatchObject({ level: "low", control: "emitted" });

    const unverified = generateConfig(input({ taskProfile: "fast", model: { ...base, reasoning_controls: controls } }));
    expect(modelOf(unverified.config)).not.toHaveProperty("body");
    expect(unverified.meta.reasoning).toMatchObject({ level: "low", control: "not_emitted" });

    const noControl = generateConfig(input({ taskProfile: "research", model: { ...base, capabilities: { tools: true, reasoning: true, images: null }, reasoning_controls: controls } }));
    expect(modelOf(noControl.config)).not.toHaveProperty("body");
    expect(noControl.meta.reasoning).toMatchObject({ level: "medium", control: "not_emitted" });
    expect(noControl.meta.reasoning.reason).toContain("medium");
  });
});

describe("permissions", () => {
  test("sandbox: commands run automatically, pushes ask, native web tools are denied", () => {
    const rules = generateConfig(input({ permissionProfile: "sandbox" })).config.permissions as Rule[];
    expect(effectOf(rules, "shell", "*")).toBe("allow");
    expect(effectOf(rules, "shell", "git push *")).toBe("ask");
    expect(effectOf(rules, "webfetch", "*")).toBe("deny");
    expect(effectOf(rules, "websearch", "*")).toBe("deny");
    expect(effectOf(rules, "lab_artifact_run", "*")).toBe("allow");
  });

  test("trusted: every shell command prompts, nothing is auto-approved, control and credential paths are denied", () => {
    const rules = generateConfig(input({ permissionProfile: "trusted" })).config.permissions as Rule[];
    expect(effectOf(rules, "shell", "*")).toBe("ask");
    expect(rules.filter((r) => r.action === "shell" && r.effect === "allow")).toEqual([]);
    expect(effectOf(rules, "shell", "sudo *")).toBe("deny");
    expect(effectOf(rules, "webfetch", "*")).toBe("deny");
    expect(effectOf(rules, "external_directory", "*")).toBe("deny");
    expect(effectOf(rules, "lab_artifact_run", "*")).toBe("ask");
    expect(effectOf(rules, "lab_memory_search", "*")).toBe("allow");
    for (const path of ["/etc/lab", "/run/lab", "/srv/lab/control", "~/.aws"]) {
      for (const action of ["read", "edit", "external_directory"]) {
        expect(effectOf(rules, action, `${path}/*`)).toBe("deny");
        expect(effectOf(rules, action, `${path}/**`)).toBe("deny");
      }
    }
    // Denials must come after the broad allows so that "last match wins" keeps them effective.
    const lastBroadAllow = rules.findLastIndex((r) => r.resource === "*" && r.effect === "allow" && ["read", "edit", "*"].includes(r.action));
    const firstPathDeny = rules.findIndex((r) => r.resource === "/etc/lab/*");
    expect(firstPathDeny).toBeGreaterThan(lastBroadAllow);
  });
});

describe("MCP servers", () => {
  const servers = (config: Record<string, unknown>) => (config.mcp as { servers: Record<string, { type: string; command: string[]; environment: Record<string, string> }> }).servers;

  test("the lab tool server is scoped to this workspace by environment and only enables the task profile's groups", () => {
    const { config, meta } = generateConfig(input({ taskProfile: "fast" }));
    const lab = servers(config).lab;
    expect(lab).toMatchObject({ type: "local", command: ["bun", "/opt/lab/current/worker/tools/mcp-server.ts"] });
    expect(lab?.environment).toMatchObject({
      LAB_WORKSPACE: "demo",
      LAB_WORKSPACE_DIR: "/srv/lab/workspaces/demo",
      LAB_KNOWLEDGE_DIR: "/srv/lab/knowledge/demo",
      LAB_CACHE_DIR: "/srv/lab/cache/demo",
      LAB_TOOL_GROUPS: "memory,artifact",
    });
    expect(meta.tool_groups).toEqual(["memory", "artifact"]);
    const rules = config.permissions as Rule[];
    const labRules = rules.filter((r) => r.action.startsWith("lab_")).map((r) => r.action.slice(4));
    expect(labRules.sort()).toEqual(TOOLS.filter((t) => t.group === "memory" || t.group === "artifact").map((t) => t.name).sort());
    expect(generateConfig(input({ dataRoot: "/data/lab" })).config.mcp).toMatchObject({ servers: { lab: { environment: { LAB_WORKSPACE_DIR: "/data/lab/workspaces/demo" } } } });
    expect(servers(generateConfig(input({ mcpCommand: ["bun", "/opt/lab/worker/tools/mcp-server.js"] })).config).lab?.command).toEqual(["bun", "/opt/lab/worker/tools/mcp-server.js"]);
  });

  test("secrets and host-specific settings are passed by reference, never by value", () => {
    const text = JSON.stringify(generateConfig(input()).config);
    expect(servers(generateConfig(input()).config).lab?.environment.LAB_INFERENCE_TOKEN).toBe("{env:LAB_INFERENCE_TOKEN}");
    expect(text).not.toMatch(/hf_|tskey-|AKIA/);
  });

  test("the browser server exists only in the sandbox and only for task profiles that enable it", () => {
    expect(Object.keys(servers(generateConfig(input({ permissionProfile: "sandbox", taskProfile: "research" })).config))).toEqual(["lab", "browser"]);
    expect(Object.keys(servers(generateConfig(input({ permissionProfile: "sandbox", taskProfile: "fast" })).config))).toEqual(["lab"]);
    expect(Object.keys(servers(generateConfig(input({ permissionProfile: "trusted", taskProfile: "deep" })).config))).toEqual(["lab"]);
    const browser = servers(generateConfig(input()).config).browser;
    expect(browser?.command).toContain("--isolated");
    expect(browser?.command).toContain("/srv/lab/workspaces/demo/artifacts/browser");
  });
});

test("generating twice gives the same result (the shared template is never mutated)", () => {
  const first = JSON.stringify(generateConfig(input({ taskProfile: "deep", permissionProfile: "trusted" })));
  generateConfig(input({ taskProfile: "fast", gatewayBaseUrl: "http://other:1/v1" }));
  expect(JSON.stringify(generateConfig(input({ taskProfile: "deep", permissionProfile: "trusted" })))).toBe(first);
  expect(JSON.stringify(generateConfig(input()).config)).not.toContain("http://other:1/v1");
});

test("bounded tool output, harness-owned compaction and workspace instructions are configured", () => {
  const { config, meta } = generateConfig(input());
  expect(config.tool_output).toEqual({ max_lines: 300, max_bytes: 12288 });
  expect(config.compaction).toMatchObject({ auto: true, background: false, buffer: "25%" });
  expect(config.instructions).toEqual(["/opt/lab/current/worker/opencode/AGENTS.md"]);
  expect(meta).toMatchObject({
    workspace: "demo",
    model: "lab/qwen-flash-primary",
    permission_profile: "sandbox",
    task_profile: "research",
    budget: { max_tool_calls: 40, max_generated_tokens: 64000, max_active_minutes: 45 },
  });
});

test("invalid input is rejected with a clear message instead of producing a config", () => {
  const bad: Partial<GenerateInput>[] = [
    { workspace: "../etc" },
    { workspace: "Has Space" },
    { toolsDir: "relative/tools" },
    { gatewayBaseUrl: "file:///etc/passwd" },
    { gatewayBaseUrl: "not a url" },
    { permissionProfile: "root" as never },
    { taskProfile: "turbo" as never },
    { model: { ...input().model, profile_id: "Bad/ID" } },
    { model: { ...input().model, output_limit_tokens: 40000 } },
    { model: { ...input().model, context_limit_tokens: 0 } },
    { dataRoot: "srv/lab" },
    { mcpCommand: [] },
    { mcpCommand: "bun mcp-server.ts" as never },
  ];
  for (const overrides of bad) expect(() => generateConfig(input(overrides))).toThrow();
});

test("CLI: JSON on stdin in, opencode.json on stdout; --meta adds the wrapper metadata", () => {
  const script = join(OPENCODE_DIR, "generate-config.ts");
  const run = (args: string[], stdin: string) => Bun.spawnSync([process.execPath, script, ...args], { stdin: Buffer.from(stdin) });
  const plain = run([], JSON.stringify(input()));
  expect(plain.exitCode).toBe(0);
  expect(JSON.parse(plain.stdout.toString())).toEqual(generateConfig(input()).config);
  const withMeta = run(["--meta"], JSON.stringify(input()));
  expect(JSON.parse(withMeta.stdout.toString())).toEqual(JSON.parse(JSON.stringify(generateConfig(input()))));
  const failed = run([], JSON.stringify(input({ workspace: "../etc" })));
  expect(failed.exitCode).toBe(1);
  expect(failed.stdout.toString()).toBe("");
  expect(failed.stderr.toString()).toContain("workspace");
});
