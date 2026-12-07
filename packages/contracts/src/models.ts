import { Type as T, type Static } from "@sinclair/typebox";
import { CLOSED, Capabilities, Engine, IsoTime, ModelRef, Nullable, StringEnum } from "./common.ts";

export const CatalogProfile = T.Object({
  id: T.String(),
  repo_id: Nullable(T.String()),
  revision: Nullable(T.String({ description: "Pinned commit SHA from versions.lock.yaml; null = unresolved" })),
  engine: Engine,
  image: Nullable(T.String({ description: "name@sha256:digest; null = unresolved" })),
  artifact_format: StringEnum(["safetensors", "gguf"]),
  quantization: Nullable(T.String()),
  architecture: Nullable(T.String()),
  purpose: T.String(),
  license: Nullable(T.String()),
  enabled: T.Boolean(),
  blockers: T.Array(T.String(), { description: "Precise reasons the profile cannot be loaded yet" }),
  limits: T.Object({
    context_default: T.Integer(),
    context_verified_max: Nullable(T.Integer()),
    output_default: T.Integer(),
    concurrent_requests: T.Integer(),
  }),
  capabilities: Capabilities,
  settings: T.Record(T.String(), T.Union([T.String(), T.Number(), T.Boolean()])),
  settings_schema_version: T.Integer(),
  resources: T.Object({
    min_gpu_vram_gib: Nullable(T.Number()),
    min_host_ram_gib: Nullable(T.Number()),
    model_disk_bytes: Nullable(T.Number()),
  }),
  docs_url: Nullable(T.String()),
});
export type CatalogProfile = Static<typeof CatalogProfile>;

export const CatalogResponse = T.Object({
  catalog_version: T.String({ description: "Content hash of catalog + lock" }),
  profiles: T.Array(CatalogProfile),
});
export type CatalogResponse = Static<typeof CatalogResponse>;

export const INVENTORY_STATES = ["verified", "partial", "missing"] as const;

export const InventoryItem = T.Object({
  inventory_id: T.String({ description: "Stable ID: sha256(repo_id@revision) prefix" }),
  repo_id: T.String(),
  revision: T.String(),
  state: StringEnum(INVENTORY_STATES),
  artifact_format: Nullable(T.String()),
  quantization: Nullable(T.String()),
  logical_bytes: Nullable(T.Number()),
  reclaimable_bytes: Nullable(T.Number()),
  verified_at: Nullable(IsoTime),
  verification: Nullable(
    T.Object({
      files_total: T.Integer(),
      files_sha256: T.Integer({ description: "Files whose SHA-256 matched a Hub-provided hash" }),
      files_git_sha1: T.Integer({ description: "Files matched by git blob hash" }),
      files_size_only: T.Integer({ description: "Files where only size could be checked" }),
    }),
  ),
  compatible_profiles: T.Array(T.String()),
  loaded: T.Boolean(),
  desired: T.Boolean(),
});
export type InventoryItem = Static<typeof InventoryItem>;

export const InventoryResponse = T.Object({
  observed_at: Nullable(IsoTime),
  stale: T.Boolean({ description: "True whenever the GPU is not running; this is the last-known disk state" }),
  volume: Nullable(T.Object({ total_bytes: T.Number(), free_bytes: T.Number(), reserve_bytes: T.Number() })),
  desired_model: Nullable(ModelRef),
  items: T.Array(InventoryItem),
});
export type InventoryResponse = Static<typeof InventoryResponse>;

export const HfModelSummary = T.Object({
  repo_id: T.String(),
  organization: Nullable(T.String()),
  description: Nullable(T.String({ description: "Plain text; untrusted" })),
  last_modified: Nullable(IsoTime),
  license: Nullable(T.String()),
  gated: T.Boolean(),
  formats: T.Array(T.String()),
  downloads: Nullable(T.Number()),
  url: T.String(),
});
export type HfModelSummary = Static<typeof HfModelSummary>;

export const ModelSearchQuery = T.Object({
  q: T.String({ minLength: 1, maxLength: 120 }),
  cursor: T.Optional(T.String({ maxLength: 400 })),
  format: T.Optional(StringEnum(["safetensors", "gguf"])),
  license: T.Optional(T.String({ maxLength: 64 })),
});

export const ModelSearchResponse = T.Object({
  items: T.Array(HfModelSummary),
  next_cursor: Nullable(T.String()),
  cached: T.Boolean(),
  fetched_at: IsoTime,
});
export type ModelSearchResponse = Static<typeof ModelSearchResponse>;

const RepoId = T.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,95}/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$" });
const ProfileId = T.String({ pattern: "^[a-z0-9][a-z0-9-]{0,63}$" });

export const ModelPlanRequest = T.Object({
  repo_id: RepoId,
  revision: T.Optional(T.String({ pattern: "^[A-Za-z0-9._-]{1,64}$", description: "Branch, tag or SHA; resolved to a SHA" })),
  profile_id: T.Optional(ProfileId),
}, CLOSED);
export type ModelPlanRequest = Static<typeof ModelPlanRequest>;

export const ModelPlan = T.Object({
  plan_id: T.String(),
  created_at: IsoTime,
  expires_at: IsoTime,
  repo_id: T.String(),
  requested_revision: T.String(),
  resolved_revision: T.String({ description: "Immutable commit SHA" }),
  license: Nullable(T.String()),
  gated: T.Boolean(),
  formats: T.Array(T.String()),
  files: T.Object({ count: T.Integer(), total_bytes: Nullable(T.Number()) }),
  disk: T.Object({
    required_bytes: Nullable(T.Number()),
    free_bytes: Nullable(T.Number({ description: "Last-known; null if the GPU has never reported" })),
    reserve_bytes: Nullable(T.Number()),
    fits: Nullable(T.Boolean()),
    inventory_stale: T.Boolean(),
  }),
  download_supported: T.Boolean(),
  load_supported: T.Boolean(),
  profile_id: Nullable(T.String()),
  blockers: T.Array(T.String()),
  warnings: T.Array(T.String()),
  requires_license_acceptance: T.Boolean(),
  will_wake_gpu: T.Boolean(),
  estimated_gpu_cost_usd: Nullable(T.Number({ description: "Null when no rate file is configured" })),
});
export type ModelPlan = Static<typeof ModelPlan>;

export const ModelDownloadRequest = T.Object({
  plan_id: T.String({ minLength: 8, maxLength: 64 }),
  accept_license: T.Optional(T.Boolean()),
  confirm_wake: T.Boolean({ description: "Operator acknowledged that this starts the paid GPU" }),
}, CLOSED);
export type ModelDownloadRequest = Static<typeof ModelDownloadRequest>;

export const ModelSettingsOverride = T.Object({
  context_tokens: T.Optional(T.Integer({ minimum: 4096, maximum: 1048576 })),
  concurrent_requests: T.Optional(T.Integer({ minimum: 1, maximum: 8 })),
  speculative_tokens: T.Optional(T.Integer({ minimum: 0, maximum: 4 })),
  kv_cache_dtype: T.Optional(StringEnum(["auto", "fp8"])),
  gpu_layers: T.Optional(T.Integer({ minimum: 0, maximum: 999 })),
}, CLOSED);
export type ModelSettingsOverride = Static<typeof ModelSettingsOverride>;

export const ModelLoadRequest = T.Object({
  profile_id: ProfileId,
  settings: T.Optional(ModelSettingsOverride),
  confirm_wake: T.Optional(T.Boolean()),
}, CLOSED);
export type ModelLoadRequest = Static<typeof ModelLoadRequest>;

export const ModelDeleteRequest = T.Object({ confirm: T.Literal("DELETE-MODEL"), confirm_wake: T.Optional(T.Boolean()) }, CLOSED);
export type ModelDeleteRequest = Static<typeof ModelDeleteRequest>;
