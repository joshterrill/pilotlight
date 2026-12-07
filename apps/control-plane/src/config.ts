export interface Config {
  mode: "live" | "mock";
  project: string;
  environment: string;
  region: string;
  version: string;
  commit: string | null;

  dataDir: string;
  releaseRoot: string;
  dashboardDir: string;
  secretsDir: string;
  pricingFile: string;

  listenHost: string;
  listenPort: number;
  adminSocket: string;
  controlSocket: string;
  accessMode: "private" | "public" | "vpn";
  operatorLogins: string[];
  allowedOrigins: string[];

  workerInstanceId: string | null;
  gpuInstanceId: string | null;
  gpuUrl: string;
  tls: { cert: string; key: string; ca: string };

  idleSeconds: number;
  wakeDeadlineSeconds: number;
  modelLoadSeconds: number;
  reservationSeconds: number;
  queueCap: number;
  perUserConcurrency: number;
  reconcileSeconds: number;
  sampleSeconds: number;
  staleAfterSeconds: number;
  gpuSessionAlertHours: number;
}

const list = (value: string | undefined): string[] => (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);

function accessMode(raw: string | undefined): Config["accessMode"] {
  if (raw === undefined || raw === "") return "private";
  if (raw !== "private" && raw !== "public" && raw !== "vpn") throw new Error(`LAB_ACCESS_MODE must be private, public or vpn, got '${raw}'`);
  return raw;
}

function integer(env: Record<string, string | undefined>, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${key} must be an integer in ${min}..${max}, got '${raw}'`);
  return value;
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const mode = env.LAB_MODE === "mock" ? "mock" : "live";
  const dataDir = env.LAB_DATA_DIR ?? "/srv/lab";
  const releaseRoot = env.LAB_RELEASE_ROOT ?? "/opt/lab/current";
  const secretsDir = env.LAB_SECRETS_DIR ?? "/etc/lab/secrets";
  const config: Config = {
    mode,
    project: env.LAB_PROJECT ?? "ai-research-lab",
    environment: env.LAB_ENVIRONMENT ?? "lab",
    region: env.LAB_AWS_REGION ?? "us-west-2",
    version: env.LAB_RELEASE_VERSION ?? "dev",
    commit: env.LAB_RELEASE_COMMIT || null,
    dataDir,
    releaseRoot,
    dashboardDir: env.LAB_DASHBOARD_DIR ?? `${releaseRoot}/dashboard`,
    secretsDir,
    pricingFile: env.LAB_PRICING_FILE ?? "/etc/lab/pricing.json",
    listenHost: env.LAB_LISTEN_HOST ?? "127.0.0.1",
    listenPort: integer(env, "LAB_LISTEN_PORT", 8080, 1, 65535),
    adminSocket: env.LAB_ADMIN_SOCKET ?? "/run/lab/admin/admin.sock",
    controlSocket: env.LAB_CONTROL_SOCKET ?? "/run/lab/gateway/control.sock",
    accessMode: accessMode(env.LAB_ACCESS_MODE),
    operatorLogins: list(env.LAB_OPERATOR_LOGINS).map((login) => login.toLowerCase()),
    allowedOrigins: list(env.LAB_ALLOWED_ORIGINS),
    workerInstanceId: env.LAB_WORKER_INSTANCE_ID || null,
    gpuInstanceId: env.LAB_GPU_INSTANCE_ID || null,
    gpuUrl: env.LAB_GPU_URL ?? "https://10.42.10.20:9443",
    tls: {
      cert: env.LAB_TLS_CERT ?? `${secretsDir}/control-client.crt`,
      key: env.LAB_TLS_KEY ?? `${secretsDir}/control-client.key`,
      ca: env.LAB_TLS_CA ?? `${secretsDir}/ca.crt`,
    },
    idleSeconds: integer(env, "LAB_IDLE_SECONDS", 900, 1, 86400),
    wakeDeadlineSeconds: integer(env, "LAB_WAKE_DEADLINE_SECONDS", 1200, 60, 7200),
    modelLoadSeconds: integer(env, "LAB_MODEL_LOAD_SECONDS", 1200, 60, 7200),
    reservationSeconds: integer(env, "LAB_RESERVATION_SECONDS", 600, 30, 3600),
    queueCap: integer(env, "LAB_QUEUE_CAP", 8, 1, 64),
    perUserConcurrency: integer(env, "LAB_PER_USER_CONCURRENCY", 1, 1, 8),
    reconcileSeconds: integer(env, "LAB_RECONCILE_SECONDS", 20, 15, 30),
    sampleSeconds: integer(env, "LAB_SAMPLE_SECONDS", 5, 2, 60),
    staleAfterSeconds: integer(env, "LAB_STALE_AFTER_SECONDS", 60, 10, 600),
    gpuSessionAlertHours: integer(env, "LAB_GPU_SESSION_ALERT_HOURS", 12, 1, 168),
  };
  if (mode === "live") {
    if (!config.gpuInstanceId || !/^i-[0-9a-f]{8,17}$/.test(config.gpuInstanceId)) {
      throw new Error("LAB_GPU_INSTANCE_ID is required (the exact managed GPU instance; no other instance can be started or stopped)");
    }
    if (config.accessMode === "vpn" && config.operatorLogins.length === 0) throw new Error("LAB_OPERATOR_LOGINS must name at least one operator identity when LAB_ACCESS_MODE is vpn");
    if (config.listenHost !== "127.0.0.1") throw new Error("the admin listener must bind 127.0.0.1; it is reached only through the host's own proxy or a port-forward");
  }
  return config;
}
