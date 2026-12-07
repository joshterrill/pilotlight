export const API = {
  session: "/api/v1/session",
  login: "/api/v1/auth/login",
  logout: "/api/v1/auth/logout",
  status: "/api/v1/status",
  gpuMetrics: "/api/v1/gpu/metrics",
  instances: "/api/v1/instances",
  gpuStart: "/api/v1/gpu/start",
  gpuStop: "/api/v1/gpu/stop",
  gpuKeepAlive: "/api/v1/gpu/keep-alive",
  workerStop: "/api/v1/worker/stop",
  modelsSearch: "/api/v1/models/search",
  modelsCatalog: "/api/v1/models/catalog",
  modelsInventory: "/api/v1/models/inventory",
  modelsPlan: "/api/v1/models/plan",
  modelsDownload: "/api/v1/models/download",
  modelsLoad: "/api/v1/models/load",
  modelsUnload: "/api/v1/models/unload",
  jobs: "/api/v1/jobs",
  benchmarks: "/api/v1/benchmarks",
  logs: "/api/v1/logs",
  costs: "/api/v1/costs",
  settings: "/api/v1/settings",
  workspaces: "/api/v1/workspaces",
} as const;

export const apiPath = {
  inventoryItem: (id: string) => `${API.modelsInventory}/${encodeURIComponent(id)}`,
  job: (id: string) => `${API.jobs}/${encodeURIComponent(id)}`,
  jobCancel: (id: string) => `${API.jobs}/${encodeURIComponent(id)}/cancel`,
  jobEvents: (id: string) => `${API.jobs}/${encodeURIComponent(id)}/events`,
};

export const NO_WAKE_ROUTES = [
  API.session,
  API.status,
  API.gpuMetrics,
  API.instances,
  API.modelsSearch,
  API.modelsCatalog,
  API.modelsInventory,
  API.modelsPlan,
  API.jobs,
  API.benchmarks,
  API.logs,
  API.costs,
  API.settings,
  API.workspaces,
] as const;

export const HEADERS = {
  csrf: "x-csrf-token",
  idempotencyKey: "idempotency-key",
  requestId: "x-request-id",
  tailscaleLogin: "tailscale-user-login",
  modelEpoch: "x-lab-model-epoch",
  modelId: "x-lab-model-id",
  promptTokensEstimated: "x-lab-prompt-tokens-estimated",
} as const;

export const GPU_API = {
  health: "/health",
  status: "/internal/status",
  metrics: "/internal/metrics",
  reserve: "/internal/reserve",
  reservations: "/internal/reservations",
  jobs: "/internal/jobs",
  inventory: "/internal/inventory",
  drain: "/internal/drain",
  chat: "/internal/chat/completions",
  logs: "/internal/logs",
} as const;
