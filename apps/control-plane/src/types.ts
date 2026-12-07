import type {
  Ec2State,
  GpuDrainRequest,
  GpuInventory,
  GpuJob,
  GpuJobRequest,
  GpuReservation,
  GpuReserveRequest,
  GpuSample,
  GpuStatus,
  LogLine,
} from "@lab/contracts";

export interface Clock {
  now(): Date;
  /** Monotonic seconds. */
  mono(): number;
  sleep(seconds: number, signal?: AbortSignal): Promise<void>;
}

export const systemClock: Clock = {
  now: () => new Date(),
  mono: () => performance.now() / 1000,
  sleep: (seconds, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const timer = setTimeout(resolve, seconds * 1000);
      signal?.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason)), { once: true });
    }),
};

export type Role = "worker" | "gpu";

export interface InstanceObservation {
  instanceId: string | null;
  instanceType: string | null;
  availabilityZone: string | null;
  privateIp: string | null;
  state: Ec2State;
  launchTime: string | null;
}

export type Ec2ErrorCode = "capacity_unavailable" | "quota_exceeded" | "not_authorized" | "incorrect_state" | "aws_error";

export class Ec2Error extends Error {
  constructor(
    readonly code: Ec2ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface Ec2 {
  describe(role: Role): Promise<InstanceObservation>;
  startGpu(): Promise<void>;
  stopGpu(): Promise<void>;
}

export class GpuApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly preAdmission: boolean,
  ) {
    super(message);
  }
}

export class GpuUnreachable extends Error {}

export interface GpuClient {
  status(): Promise<GpuStatus>;
  metrics(): Promise<GpuSample>;
  inventory(): Promise<GpuInventory>;
  reserve(request: GpuReserveRequest): Promise<GpuReservation>;
  releaseReservation(id: string): Promise<void>;
  submitJob(request: GpuJobRequest): Promise<GpuJob>;
  job(id: string): Promise<GpuJob>;
  cancelJob(id: string): Promise<GpuJob>;
  drain(request: GpuDrainRequest): Promise<GpuStatus>;
  logs(service: string, limit: number): Promise<LogLine[]>;
}

export const iso = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, "Z");
