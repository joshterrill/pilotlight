import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ToolError } from "../lib/errors.ts";
import { redact } from "../lib/redact.ts";
import type { WorkspaceEnv } from "../lib/workspace.ts";

export interface SearchArgs {
  query: string;
  max_results?: number;
}
export interface SearchHit {
  rank: number;
  title: string;
  url: string;
  snippet: string;
  engine: string;
}
export interface SearchResult {
  provider: string;
  retrieved_at: string;
  cached: boolean;
  results: SearchHit[];
  unresponsive_engines?: string[];
}
export interface SearchDeps {
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  now?: () => number;
}

interface RawHit {
  title?: unknown;
  url?: unknown;
  snippet?: unknown;
  engine?: unknown;
}
interface ProviderAnswer {
  hits: RawHit[];
  unresponsive?: string[];
}
type Provider = (query: string, max: number, env: Record<string, string | undefined>, doFetch: typeof fetch) => Promise<ProviderAnswer>;

const REQUEST_TIMEOUT_MS = 15_000;

async function requestJson(doFetch: typeof fetch, url: string, init: RequestInit): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await doFetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (error) {
    throw new ToolError("search_unavailable", `Search backend unreachable: ${String((error as Error).message).slice(0, 120)}`, true);
  }
  if (response.status === 429) throw new ToolError("search_rate_limited", "Search backend is rate limiting requests", true);
  if (!response.ok) throw new ToolError("search_upstream_error", `Search backend returned HTTP ${response.status}`, response.status >= 500);
  try {
    return (await response.json()) as Record<string, unknown>;
  } catch {
    throw new ToolError("search_bad_response", "Search backend did not return JSON");
  }
}

const asArray = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? (value as Record<string, unknown>[]) : []);

const searxng: Provider = async (query, _max, env, doFetch) => {
  const url = new URL("/search", env.LAB_SEARXNG_URL || "http://127.0.0.1:8888");
  url.searchParams.set("q", query);
  url.searchParams.set("format", "json");
  const body = await requestJson(doFetch, url.toString(), { headers: { accept: "application/json" } });
  return {
    hits: asArray(body.results).map((r) => ({ title: r.title, url: r.url, snippet: r.content, engine: r.engine ?? (Array.isArray(r.engines) ? r.engines[0] : undefined) })),
    unresponsive: (Array.isArray(body.unresponsive_engines) ? body.unresponsive_engines : [])
      .slice(0, 10)
      .map((entry) => (Array.isArray(entry) ? entry.map(String).join(": ") : String(entry)).slice(0, 80)),
  };
};

const tavily: Provider = async (query, max, env, doFetch) => {
  const body = await requestJson(doFetch, "https://api.tavily.com/search", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${env.TAVILY_API_KEY}` },
    body: JSON.stringify({ query, max_results: max }),
  });
  return { hits: asArray(body.results).map((r) => ({ title: r.title, url: r.url, snippet: r.content, engine: "tavily" })) };
};

const exa: Provider = async (query, max, env, doFetch) => {
  const body = await requestJson(doFetch, "https://api.exa.ai/search", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": String(env.EXA_API_KEY) },
    body: JSON.stringify({ query, numResults: max, contents: { text: { maxCharacters: 300 } } }),
  });
  return { hits: asArray(body.results).map((r) => ({ title: r.title, url: r.url, snippet: r.text, engine: "exa" })) };
};

const PROVIDERS: Record<string, { run: Provider; keyEnv?: string }> = {
  searxng: { run: searxng },
  tavily: { run: tavily, keyEnv: "TAVILY_API_KEY" },
  exa: { run: exa, keyEnv: "EXA_API_KEY" },
};

const clean = (value: unknown, max: number) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");

export async function webSearch(env: WorkspaceEnv, args: SearchArgs, deps: SearchDeps = {}): Promise<SearchResult> {
  const config = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const max = args.max_results ?? 8;
  if (typeof args.query !== "string" || !args.query.trim() || args.query.length > 400) throw new ToolError("invalid_argument", "query must be 1-400 characters");
  if (!Number.isInteger(max) || max < 1 || max > 10) throw new ToolError("invalid_argument", "max_results must be between 1 and 10");
  const query = args.query.trim();

  // `||`: OpenCode substitutes unset {env:NAME} references with an empty string.
  const name = config.LAB_SEARCH_PROVIDER || "searxng";
  const provider = PROVIDERS[name];
  if (!provider) throw new ToolError("search_provider_not_configured", `Unknown search provider "${name.slice(0, 40)}"; use searxng, tavily or exa`);
  if (provider.keyEnv && !config[provider.keyEnv]) throw new ToolError("search_provider_not_configured", `${provider.keyEnv} is not set for provider ${name}`);

  const ttlMs = Number(config.LAB_SEARCH_CACHE_TTL_SECONDS || 900) * 1000;
  const cacheDir = join(env.cacheDir, "search");
  const cachePath = join(cacheDir, `q-${createHash("sha256").update(`${name}\n${query}\n${max}`).digest("hex")}.json`);
  if (existsSync(cachePath)) {
    const entry = JSON.parse(readFileSync(cachePath, "utf8")) as { stored_at: number; result: SearchResult };
    if (now() - entry.stored_at < ttlMs) return { ...entry.result, cached: true };
  }

  const answer = await provider.run(query, max, config, deps.fetch ?? fetch);
  const results: SearchHit[] = [];
  for (const hit of answer.hits) {
    if (results.length >= max) break;
    const url = clean(hit.url, 500);
    if (!/^https?:\/\//i.test(url)) continue;
    results.push({ rank: results.length + 1, title: redact(clean(hit.title, 200), config), url, snippet: redact(clean(hit.snippet, 300), config), engine: clean(hit.engine, 40) || name });
  }
  const result: SearchResult = {
    provider: name,
    retrieved_at: new Date(now()).toISOString(),
    cached: false,
    results,
    ...(answer.unresponsive?.length ? { unresponsive_engines: answer.unresponsive } : {}),
  };
  if (results.length > 0) {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(cachePath, JSON.stringify({ stored_at: now(), result }));
  }
  return result;
}
