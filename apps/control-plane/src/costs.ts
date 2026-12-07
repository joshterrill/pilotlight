import { existsSync, readFileSync, statSync } from "node:fs";
import type { CostsResponse, Ec2State } from "@lab/contracts";
import type { Store } from "@lab/db";
import { costPerMillionTokens } from "@lab/observability";
import type { Config } from "./config.ts";
import { type Clock, iso } from "./types.ts";
import type { BudgetGate } from "./wake.ts";

export interface Rates {
  source: string;
  as_of: string;
  region: string;
  gpu_hourly_usd: number;
  worker_hourly_usd: number;
  ebs_gp3_gb_month_usd: number;
  ebs_gp3_iops_month_usd: number;
  ebs_gp3_throughput_mibps_month_usd: number;
  public_ipv4_hourly_usd: number;
}

export interface StorageSizes {
  workerRootGib: number;
  workerDataGib: number;
  gpuRootGib: number;
  gpuModelGib: number;
  gpuModelIops: number;
  gpuModelThroughputMibps: number;
}

const REQUIRED = ["gpu_hourly_usd", "worker_hourly_usd", "ebs_gp3_gb_month_usd", "public_ipv4_hourly_usd"] as const;
const HOURS_PER_MONTH = 730;

export function parseRates(text: string, region: string): { rates: Rates | null; reason: string | null } {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text);
  } catch {
    return { rates: null, reason: "Rate file is not valid JSON." };
  }
  for (const key of REQUIRED) {
    if (typeof raw[key] !== "number" || !Number.isFinite(raw[key]) || (raw[key] as number) < 0) {
      return { rates: null, reason: `Rate file has no value for ${key}; fill it from current AWS pricing.` };
    }
  }
  if (typeof raw.source !== "string" || typeof raw.as_of !== "string") return { rates: null, reason: "Rate file must record its source and as_of date." };
  if (raw.region !== region) return { rates: null, reason: `Rate file is for region ${String(raw.region)}, not ${region}.` };
  const optional = (key: string) => (typeof raw[key] === "number" && Number.isFinite(raw[key]) ? (raw[key] as number) : 0);
  return {
    rates: {
      source: raw.source, as_of: raw.as_of, region,
      gpu_hourly_usd: raw.gpu_hourly_usd as number, worker_hourly_usd: raw.worker_hourly_usd as number,
      ebs_gp3_gb_month_usd: raw.ebs_gp3_gb_month_usd as number, public_ipv4_hourly_usd: raw.public_ipv4_hourly_usd as number,
      ebs_gp3_iops_month_usd: optional("ebs_gp3_iops_month_usd"),
      ebs_gp3_throughput_mibps_month_usd: optional("ebs_gp3_throughput_mibps_month_usd"),
    },
    reason: null,
  };
}

export class Costs implements BudgetGate {
  private cached: { mtimeMs: number; value: { rates: Rates | null; reason: string | null } } | null = null;

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly config: Pick<Config, "pricingFile" | "region">,
    private readonly storage: StorageSizes,
  ) {}

  rates(): { rates: Rates | null; reason: string | null } {
    const path = this.config.pricingFile;
    if (!existsSync(path)) return { rates: null, reason: "No rate file is configured (copy config/pricing.example.json and fill it in)." };
    const mtimeMs = statSync(path).mtimeMs;
    if (this.cached?.mtimeMs !== mtimeMs) this.cached = { mtimeMs, value: parseRates(readFileSync(path, "utf8"), this.config.region) };
    return this.cached.value;
  }

  /** Billing stops when the instance leaves `running`. */
  recordGpuState(state: Ec2State, launchTime: string | null): void {
    const open = this.store.get<{ id: number }>("SELECT id FROM cost_intervals WHERE role = 'gpu' AND ended_at IS NULL");
    const now = iso(this.clock.now());
    if (state === "running" && !open) {
      this.store.run("INSERT INTO cost_intervals (role, started_at, start_estimated) VALUES ('gpu', ?, ?)", launchTime ?? now, launchTime ? 0 : 1);
    } else if (open && (state === "stopping" || state === "stopped" || state === "terminated" || state === "shutting-down")) {
      this.store.run("UPDATE cost_intervals SET ended_at = ?, end_estimated = 1 WHERE id = ?", now, open.id);
    }
  }

  gpuSeconds(from: Date): { seconds: number; estimated: boolean; openSince: string | null } {
    const now = this.clock.now().getTime();
    let seconds = 0;
    let estimated = false;
    let openSince: string | null = null;
    for (const row of this.store.all<{ started_at: string; ended_at: string | null; start_estimated: number; end_estimated: number }>(
      "SELECT started_at, ended_at, start_estimated, end_estimated FROM cost_intervals WHERE role = 'gpu' AND (ended_at IS NULL OR ended_at >= ?)", iso(from),
    )) {
      const start = Math.max(Date.parse(row.started_at), from.getTime());
      const end = row.ended_at ? Date.parse(row.ended_at) : now;
      if (end > start) seconds += (end - start) / 1000;
      estimated ||= Boolean(row.start_estimated || row.end_estimated);
      if (!row.ended_at) openSince = row.started_at;
    }
    return { seconds, estimated, openSince };
  }

  private monthStart(): Date {
    const now = this.clock.now();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  }

  monthToDateGpuUsd(): number | null {
    const { rates } = this.rates();
    return rates ? (this.gpuSeconds(this.monthStart()).seconds / 3600) * rates.gpu_hourly_usd : null;
  }

  hardLimit(): number | null {
    return this.store.setting<number | null>("gpu_budget_hard_limit_usd", null);
  }

  softThresholds(): number[] {
    return this.store.setting<number[]>("gpu_budget_soft_thresholds_percent", [50, 80, 100]);
  }

  budget(): { state: "unset" | "ok" | "soft_alert" | "hard_limit"; percentUsed: number | null; hardLimit: number | null } {
    const hardLimit = this.hardLimit();
    const spent = this.monthToDateGpuUsd();
    if (hardLimit === null) return { state: "unset", percentUsed: null, hardLimit };
    // A cap that cannot be evaluated must not silently allow spend: no rates => treat the cap as reached.
    if (spent === null) return { state: "hard_limit", percentUsed: null, hardLimit };
    const percentUsed = (spent / hardLimit) * 100;
    if (percentUsed >= 100) return { state: "hard_limit", percentUsed, hardLimit };
    const lowest = Math.min(...this.softThresholds(), 100);
    return { state: percentUsed >= lowest ? "soft_alert" : "ok", percentUsed, hardLimit };
  }

  canStart(): { ok: boolean; reason: string | null } {
    const budget = this.budget();
    if (budget.state !== "hard_limit") return { ok: true, reason: null };
    return {
      ok: false,
      reason: budget.percentUsed === null
        ? "A GPU budget is set but no valid rate file is configured, so spend cannot be estimated. Fix the rate file or change the budget."
        : `The monthly GPU budget of $${budget.hardLimit!.toFixed(2)} has been reached (estimated). Raise it in Settings to continue.`,
    };
  }

  response(): CostsResponse {
    const { rates, reason } = this.rates();
    const now = this.clock.now();
    const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const month = this.gpuSeconds(this.monthStart());
    const day = this.gpuSeconds(today);
    const sessionSeconds = month.openSince ? (now.getTime() - Date.parse(month.openSince)) / 1000 : null;
    const usd = (seconds: number | null) => (rates && seconds !== null ? (seconds / 3600) * rates.gpu_hourly_usd : null);
    const tokens = this.store.get<{ n: number | null }>(
      "SELECT SUM(completion_tokens) AS n FROM inference_requests WHERE ingress_at >= ?", iso(this.monthStart()),
    )!.n;
    const budget = this.budget();
    const s = this.storage;
    const storageUsd = rates
      ? (s.workerRootGib + s.workerDataGib + s.gpuRootGib + s.gpuModelGib) * rates.ebs_gp3_gb_month_usd
        + Math.max(0, s.gpuModelIops - 3000) * rates.ebs_gp3_iops_month_usd
        + Math.max(0, s.gpuModelThroughputMibps - 125) * rates.ebs_gp3_throughput_mibps_month_usd
      : null;
    return {
      generated_at: iso(now),
      rates: rates && {
        source: rates.source, as_of: rates.as_of, region: rates.region, gpu_hourly_usd: rates.gpu_hourly_usd,
        worker_hourly_usd: rates.worker_hourly_usd, ebs_gp3_gb_month_usd: rates.ebs_gp3_gb_month_usd,
        public_ipv4_hourly_usd: rates.public_ipv4_hourly_usd,
      },
      rates_missing_reason: reason,
      gpu: {
        session_elapsed_seconds: sessionSeconds, session_estimate_usd: usd(sessionSeconds),
        today_seconds: day.seconds, today_estimate_usd: usd(day.seconds),
        month_seconds: month.seconds, month_estimate_usd: usd(month.seconds),
        intervals_estimated: month.estimated,
      },
      fixed_monthly: {
        worker_compute_usd: rates ? rates.worker_hourly_usd * HOURS_PER_MONTH : null,
        storage_usd: storageUsd,
        // One public IPv4 per instance while it is running; the worker's is counted for the whole month.
        public_ipv4_usd: rates ? rates.public_ipv4_hourly_usd * HOURS_PER_MONTH : null,
      },
      cost_per_million_tokens_usd: costPerMillionTokens(usd(month.seconds), tokens),
      budget: { hard_limit_usd: budget.hardLimit, soft_thresholds_percent: this.softThresholds(), percent_used: budget.percentUsed, state: budget.state },
      actual_billing: null,
    };
  }
}
