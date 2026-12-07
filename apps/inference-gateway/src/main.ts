import { readFileSync } from "node:fs";
import { GPU_API, HEADERS } from "@lab/contracts";
import { createLogger } from "@lab/observability";
import { type Control, type Upstream, createGateway } from "./app.ts";

const env = process.env;
const log = createLogger("gateway");
const controlSocket = env.LAB_CONTROL_SOCKET ?? "/run/lab/gateway/control.sock";
const gpuUrl = env.LAB_GPU_URL ?? "https://10.42.10.20:9443";
const secrets = env.LAB_GATEWAY_SECRETS_DIR ?? "/etc/lab/gateway-secrets";
const tlsFiles = { cert: `${secrets}/gateway-client.crt`, key: `${secrets}/gateway-client.key`, ca: `${secrets}/ca.crt` };
const maxBodyBytes = Number(env.LAB_MAX_BODY_BYTES ?? 8 * 1024 * 1024);
const requestSeconds = Number(env.LAB_MAX_REQUEST_SECONDS ?? 3600);

const control: Control = {
  async request(method, path, body) {
    const response = await fetch(`http://localhost${path}`, {
      unix: controlSocket,
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  },
};

const upstream: Upstream = (body, requestId, signal) =>
  fetch(`${gpuUrl}${GPU_API.chat}`, {
    method: "POST",
    headers: { "content-type": "application/json", [HEADERS.requestId]: requestId },
    body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(requestSeconds * 1000)]),
    // Long prefill sends no bytes for a long time; that is not a dead connection.
    timeout: false,
    tls: { cert: readFileSync(tlsFiles.cert, "utf8"), key: readFileSync(tlsFiles.key, "utf8"), ca: readFileSync(tlsFiles.ca, "utf8") },
  });

const gateway = createGateway({
  control,
  upstream,
  options: {
    queueCap: Number(env.LAB_QUEUE_CAP ?? 8),
    perUserConcurrency: Number(env.LAB_PER_USER_CONCURRENCY ?? 1),
    maxBodyBytes,
    pollSeconds: 1,
    wakeDeadlineSeconds: Number(env.LAB_WAKE_DEADLINE_SECONDS ?? 1200),
  },
  sleep: (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000)),
  now: () => performance.now() / 1000,
});

for (const address of (env.LAB_GATEWAY_LISTEN ?? "127.0.0.1:8787").split(",").map((item) => item.trim()).filter(Boolean)) {
  const [hostname, port] = address.split(":");
  if (hostname === "0.0.0.0" || hostname === "::") throw new Error("the inference gateway must not listen on all interfaces");
  Bun.serve({ hostname, port: Number(port), fetch: (request) => gateway.fetch(request), maxRequestBodySize: maxBodyBytes, idleTimeout: 0 });
  log.info("listening", { address });
}
