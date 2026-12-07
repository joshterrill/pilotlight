/**
 * Only the fixed Hub API host is contacted; callers supply a repository ID and revision, never a URL.
 * Everything returned by the Hub is untrusted text.
 */
import { createHash } from "node:crypto";
import type { CatalogProfile, HfModelSummary, ModelPlan, ModelPlanRequest, ModelSearchResponse } from "@lab/contracts";
import type { Store } from "@lab/db";
import { ApiFault } from "./auth.ts";
import type { Catalog } from "./catalog.ts";
import { type Clock, iso } from "./types.ts";

const HUB = "https://huggingface.co";
const CACHE_SECONDS = 900;
const PLAN_SECONDS = 1800;
const RATE_PER_MINUTE = 30;
const CURSOR = /^[A-Za-z0-9+/=_%.-]{1,400}$/;
const SAFE_PART = /^[A-Za-z0-9][A-Za-z0-9._+=-]{0,200}$/;
const WEIGHTS = { safetensors: ".safetensors", gguf: ".gguf" } as const;
// Mirrors SUPPORT_PATTERNS in gpu/supervisor/models.py.
const SUPPORT = new Set(["config.json", "generation_config.json", "tokenizer.json", "tokenizer_config.json", "special_tokens_map.json",
  "added_tokens.json", "vocab.json", "merges.txt", "vocab.txt", "tokenizer.model", "chat_template.jinja", "chat_template.json",
  "preprocessor_config.json", "processor_config.json", "hf_quant_config.json"]);

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

interface HubFile {
  path: string;
  size: number | null;
}

export interface HubRevision {
  sha: string;
  gated: boolean;
  license: string | null;
  files: HubFile[];
}

const safePath = (path: string) => path.length > 0 && !path.startsWith("/") && !path.includes("\\") && path.split("/").every((part) => SAFE_PART.test(part));

export class Hub {
  private calls: number[] = [];

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly fetchFn: FetchLike = fetch,
    private readonly token: string | null = null,
  ) {}

  private async getJson(url: string): Promise<{ body: unknown; link: string | null; cached: boolean; fetchedAt: string }> {
    const key = createHash("sha256").update(url).digest("hex");
    const now = this.clock.now();
    const hit = this.store.get<{ fetched_at: string; body: string }>("SELECT fetched_at, body FROM hf_cache WHERE key = ?", key);
    if (hit && now.getTime() - Date.parse(hit.fetched_at) < CACHE_SECONDS * 1000) {
      const { body, link } = JSON.parse(hit.body);
      return { body, link, cached: true, fetchedAt: hit.fetched_at };
    }
    const mono = this.clock.mono();
    this.calls = this.calls.filter((at) => mono - at < 60);
    if (this.calls.length >= RATE_PER_MINUTE) throw new ApiFault(429, "rate_limited", "Too many Hugging Face lookups; wait a minute.", true);
    this.calls.push(mono);

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        headers: { accept: "application/json", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
        signal: AbortSignal.timeout(20_000),
        redirect: "error",
      });
    } catch (error) {
      throw new ApiFault(502, "hub_unreachable", `Hugging Face did not answer: ${error instanceof Error ? error.message : String(error)}`, true);
    }
    if (response.status === 404) throw new ApiFault(404, "not_found", "No such repository or revision on Hugging Face.");
    if (response.status === 401 || response.status === 403) {
      throw new ApiFault(403, "hub_access_denied", "Hugging Face denied access. The repository may be gated: accept its license on huggingface.co and register a read token.");
    }
    if (response.status === 429) throw new ApiFault(429, "rate_limited", "Hugging Face is rate limiting this lab; try again later.", true);
    if (!response.ok) throw new ApiFault(502, "hub_error", `Hugging Face returned HTTP ${response.status}.`, true);
    const body = await response.json();
    const link = response.headers.get("link");
    this.store.run("INSERT OR REPLACE INTO hf_cache (key, fetched_at, body) VALUES (?, ?, ?)", key, iso(now), JSON.stringify({ body, link }));
    return { body, link, cached: false, fetchedAt: iso(now) };
  }

  async search(query: { q: string; cursor?: string; format?: string; license?: string }): Promise<ModelSearchResponse> {
    if (query.cursor && !CURSOR.test(query.cursor)) throw new ApiFault(422, "invalid_request", "Invalid cursor.");
    const url = new URL(`${HUB}/api/models`);
    url.searchParams.set("search", query.q);
    url.searchParams.set("limit", "20");
    url.searchParams.set("sort", "downloads");
    url.searchParams.set("direction", "-1");
    if (query.format) url.searchParams.append("filter", query.format);
    if (query.license) url.searchParams.append("filter", `license:${query.license}`);
    if (query.cursor) url.searchParams.set("cursor", query.cursor);
    const { body, link, cached, fetchedAt } = await this.getJson(url.toString());

    const items: HfModelSummary[] = [];
    for (const raw of Array.isArray(body) ? body : []) {
      const id = typeof raw?.id === "string" ? raw.id : typeof raw?.modelId === "string" ? raw.modelId : null;
      if (!id || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(id)) continue;
      const tags: string[] = Array.isArray(raw.tags) ? raw.tags.filter((tag: unknown) => typeof tag === "string") : [];
      items.push({
        repo_id: id,
        organization: id.split("/")[0] ?? null,
        description: typeof raw.pipeline_tag === "string" ? raw.pipeline_tag.slice(0, 200) : null,
        last_modified: typeof raw.lastModified === "string" ? raw.lastModified : null,
        license: tags.find((tag) => tag.startsWith("license:"))?.slice(8, 72) ?? null,
        gated: raw.gated === true || raw.gated === "auto" || raw.gated === "manual",
        formats: (["safetensors", "gguf"] as const).filter((format) => tags.includes(format)),
        downloads: typeof raw.downloads === "number" ? raw.downloads : null,
        url: `${HUB}/${id}`,
      });
    }
    const next = /<[^>]*[?&]cursor=([^&>]+)[^>]*>;\s*rel="next"/.exec(link ?? "")?.[1] ?? null;
    return { items, next_cursor: next && CURSOR.test(next) ? next : null, cached, fetched_at: fetchedAt };
  }

  async resolve(repoId: string, revision: string): Promise<HubRevision> {
    const { body } = await this.getJson(`${HUB}/api/models/${repoId}/revision/${encodeURIComponent(revision)}?blobs=true`);
    const raw = body as Record<string, any>;
    if (typeof raw?.sha !== "string" || !/^[0-9a-f]{40}$/.test(raw.sha)) throw new ApiFault(502, "hub_error", "Hugging Face did not return a commit SHA.");
    const tags: string[] = Array.isArray(raw.tags) ? raw.tags : [];
    const license = typeof raw.cardData?.license === "string" ? raw.cardData.license
      : (tags.find((tag) => typeof tag === "string" && tag.startsWith("license:"))?.slice(8) ?? null);
    return {
      sha: raw.sha,
      gated: raw.gated === true || raw.gated === "auto" || raw.gated === "manual",
      license: license ? String(license).slice(0, 64) : null,
      files: (Array.isArray(raw.siblings) ? raw.siblings : [])
        .filter((file: any) => typeof file?.rfilename === "string")
        .map((file: any) => ({ path: file.rfilename as string, size: typeof file.size === "number" ? file.size : null })),
    };
  }
}

interface PlanContext {
  catalog: Catalog;
  inventory: { stale: boolean; volume: { free_bytes: number; reserve_bytes: number } | null; verified: (repoId: string, revision: string) => boolean };
  gpuRunning: boolean;
  now: Date;
}

export function buildPlan(request: ModelPlanRequest, hub: HubRevision, context: PlanContext): ModelPlan {
  const { catalog } = context;
  const blockers: string[] = [];
  const warnings: string[] = [];
  const profile: CatalogProfile | undefined = request.profile_id
    ? catalog.profiles.find((candidate) => candidate.id === request.profile_id)
    : catalog.profiles.find((candidate) => candidate.repo_id === request.repo_id);
  if (request.profile_id && !profile) throw new ApiFault(422, "invalid_request", "Unknown profile.");
  if (profile && profile.repo_id !== request.repo_id) throw new ApiFault(422, "invalid_request", "That profile is for a different repository.");

  const unsafe = hub.files.filter((file) => !safePath(file.path));
  const formats = (Object.keys(WEIGHTS) as Array<keyof typeof WEIGHTS>).filter((format) => hub.files.some((file) => file.path.endsWith(WEIGHTS[format])));
  const format = profile && formats.includes(profile.artifact_format) ? profile.artifact_format : formats[0];
  const modelFile = typeof profile?.settings.model_file === "string" ? profile.settings.model_file : null;
  const selected = format
    ? hub.files.filter((file) => (file.path.endsWith(WEIGHTS[format]) && (format !== "gguf" || !modelFile || file.path === modelFile)) || SUPPORT.has(file.path))
    : [];
  const sizes = selected.map((file) => file.size);
  const totalBytes = selected.length > 0 && sizes.every((size): size is number => size !== null) ? sizes.reduce((sum, size) => sum + size, 0) : null;

  let downloadSupported = true;
  if (unsafe.length > 0) (downloadSupported = false), blockers.push(`Repository contains unsafe file paths (${unsafe.length}); it will not be downloaded.`);
  if (!format) (downloadSupported = false), blockers.push("Repository has no safetensors or GGUF weights. Pickle checkpoints and custom code are never downloaded.");
  if (profile && catalog.downloadAllowed.get(profile.id) === false) (downloadSupported = false), blockers.push(`Downloading is disabled for profile ${profile.id}.`);
  if (format === "gguf" && !modelFile && selected.filter((file) => file.path.endsWith(".gguf")).length > 1) {
    warnings.push("This repository has several GGUF files and all would be downloaded. Add a catalog profile naming one file to download less.");
  }

  let loadSupported = false;
  if (!profile) {
    blockers.push("No vetted profile matches this repository. It can be downloaded for later validation, but not loaded until a reviewed profile is added to models/catalog.yaml.");
  } else if (!profile.enabled) {
    blockers.push(...profile.blockers.map((blocker) => `Profile ${profile.id}: ${blocker}`));
  } else if (profile.revision !== hub.sha) {
    blockers.push(`Profile ${profile.id} is pinned to ${profile.revision?.slice(0, 12)}, not this revision (${hub.sha.slice(0, 12)}).`);
  } else {
    loadSupported = downloadSupported;
  }

  const volume = context.inventory.volume;
  const fits = volume && totalBytes !== null ? volume.free_bytes - totalBytes >= volume.reserve_bytes : null;
  if (fits === false) (downloadSupported = false), blockers.push("Not enough free space on the model volume once the reserve is kept free.");
  if (context.inventory.verified(request.repo_id, hub.sha)) warnings.push("This exact revision is already downloaded and verified.");
  if (context.inventory.stale) warnings.push("Disk figures are the last known values; the GPU re-reports its real inventory when it starts.");
  if (hub.gated) warnings.push("This repository is gated: accept its license on huggingface.co and make sure a read token is registered.");
  warnings.push("Whether the model fits in GPU and host memory is not inferred from file size or parameter count; it is known only after a real load.");
  if (!context.gpuRunning) warnings.push("Downloading starts the GPU instance, which is billed until it stops itself after 15 idle minutes.");

  return {
    plan_id: crypto.randomUUID(),
    created_at: iso(context.now),
    expires_at: iso(new Date(context.now.getTime() + PLAN_SECONDS * 1000)),
    repo_id: request.repo_id,
    requested_revision: request.revision ?? "main",
    resolved_revision: hub.sha,
    license: hub.license ?? profile?.license ?? null,
    gated: hub.gated,
    formats,
    files: { count: selected.length, total_bytes: totalBytes },
    disk: { required_bytes: totalBytes, free_bytes: volume?.free_bytes ?? null, reserve_bytes: volume?.reserve_bytes ?? null, fits, inventory_stale: context.inventory.stale },
    download_supported: downloadSupported,
    load_supported: loadSupported,
    profile_id: profile?.id ?? null,
    blockers,
    warnings,
    requires_license_acceptance: hub.gated,
    will_wake_gpu: !context.gpuRunning,
    estimated_gpu_cost_usd: null,
  };
}

export function downloadParams(plan: ModelPlan, catalog: Catalog): { repo_id: string; revision: string; artifact_format: string; files?: string[] } {
  const profile = catalog.profiles.find((candidate) => candidate.id === plan.profile_id);
  const format = profile && plan.formats.includes(profile.artifact_format) ? profile.artifact_format : plan.formats[0]!;
  const modelFile = typeof profile?.settings.model_file === "string" ? profile.settings.model_file : null;
  return { repo_id: plan.repo_id, revision: plan.resolved_revision, artifact_format: format, ...(format === "gguf" && modelFile ? { files: [modelFile] } : {}) };
}
