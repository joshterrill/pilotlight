import { readFileSync } from "node:fs";
import {
  GPU_API,
  type GpuDrainRequest,
  GpuInventory,
  GpuJob,
  type GpuJobRequest,
  GpuReservation,
  type GpuReserveRequest,
  GpuSample,
  GpuStatus,
  type LogLine,
  parse,
} from "@lab/contracts";
import { GpuApiError, type GpuClient, GpuUnreachable } from "./types.ts";

type Schema = Parameters<typeof parse>[0];

export interface MtlsFiles {
  cert: string;
  key: string;
  ca: string;
}

export class HttpGpuClient implements GpuClient {
  constructor(
    private readonly baseUrl: string,
    private readonly files: MtlsFiles,
    private readonly timeoutMs = 10_000,
  ) {}

  /** Read on every call so a rotated certificate is picked up without a restart (files are tiny). */
  private tls() {
    return { cert: readFileSync(this.files.cert, "utf8"), key: readFileSync(this.files.key, "utf8"), ca: readFileSync(this.files.ca, "utf8") };
  }

  private async call<T>(method: string, path: string, schema: Schema | null, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
        tls: this.tls(),
      });
    } catch (error) {
      throw new GpuUnreachable(error instanceof Error ? error.message : String(error));
    }
    const payload: any = await response.json().catch(() => null);
    if (!response.ok) {
      throw new GpuApiError(response.status, payload?.code ?? "gpu_error", payload?.message ?? `GPU returned HTTP ${response.status}`,
        payload?.retryable === true, payload?.pre_admission === true);
    }
    return (schema ? parse(schema, payload) : payload) as T;
  }

  status = () => this.call<GpuStatus>("GET", GPU_API.status, GpuStatus);
  metrics = () => this.call<GpuSample>("GET", GPU_API.metrics, GpuSample);
  inventory = () => this.call<GpuInventory>("GET", GPU_API.inventory, GpuInventory);
  reserve = (request: GpuReserveRequest) => this.call<GpuReservation>("POST", GPU_API.reserve, GpuReservation, request);
  releaseReservation = async (id: string) => void (await this.call("DELETE", `${GPU_API.reservations}/${encodeURIComponent(id)}`, null));
  submitJob = (request: GpuJobRequest) => this.call<GpuJob>("POST", GPU_API.jobs, GpuJob, request);
  job = (id: string) => this.call<GpuJob>("GET", `${GPU_API.jobs}/${encodeURIComponent(id)}`, GpuJob);
  cancelJob = (id: string) => this.call<GpuJob>("POST", `${GPU_API.jobs}/${encodeURIComponent(id)}/cancel`, GpuJob);
  drain = (request: GpuDrainRequest) => this.call<GpuStatus>("POST", GPU_API.drain, GpuStatus, request);
  logs = async (service: string, limit: number) =>
    (await this.call<{ lines: LogLine[] }>("GET", `${GPU_API.logs}?service=${encodeURIComponent(service)}&limit=${limit}`, null)).lines;
}
