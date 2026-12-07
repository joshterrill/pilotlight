import { existsSync, readFileSync, statfsSync } from "node:fs";
import { cpus, freemem, totalmem } from "node:os";
import type { HostSample, LogLine } from "@lab/contracts";
import { redact } from "@lab/observability";

const WORKER_LOG_UNITS: Record<string, string> = {
  control: "lab-control.service",
  gateway: "lab-gateway.service",
  search: "lab-search.service",
  backup: "lab-backup.service",
};
const LEVELS: LogLine["level"][] = ["error", "error", "error", "error", "warning", "info", "info", "debug"];
const SHUTDOWN_UNIT = "lab-worker-shutdown.service";

export function createWorkerSampler(dataDir: string): () => HostSample {
  let previous: { idle: number; total: number } | null = null;
  return () => {
    const times = cpus().reduce((sum, cpu) => {
      const total = Object.values(cpu.times).reduce((a, b) => a + b, 0);
      return { idle: sum.idle + cpu.times.idle, total: sum.total + total };
    }, { idle: 0, total: 0 });
    const cpuPercent = previous && times.total > previous.total
      ? 100 * (1 - (times.idle - previous.idle) / (times.total - previous.total)) : null;
    previous = times;

    // MemAvailable is the honest "free" on Linux; os.freemem() ignores reclaimable cache.
    const meminfo = readMeminfo();
    const total = meminfo.MemTotal ?? totalmem();
    const available = meminfo.MemAvailable ?? freemem();
    const swapUsed = meminfo.SwapTotal !== undefined && meminfo.SwapFree !== undefined ? meminfo.SwapTotal - meminfo.SwapFree : null;

    const disks = [];
    for (const mount of new Set(["/", dataDir])) {
      try {
        const stats = statfsSync(mount);
        disks.push({ mount, total_bytes: stats.blocks * stats.bsize, used_bytes: (stats.blocks - stats.bfree) * stats.bsize });
      } catch {
        // not mounted (dev machine): reported as absent, not as zero
      }
    }
    return { cpu_percent: cpuPercent, memory_total_bytes: total, memory_used_bytes: total - available, swap_used_bytes: swapUsed, disks };
  };
}

function readMeminfo(): Record<string, number> {
  try {
    const out: Record<string, number> = {};
    for (const line of readFileSync("/proc/meminfo", "utf8").split("\n")) {
      const match = /^(\w+):\s+(\d+) kB/.exec(line);
      if (match) out[match[1]!] = Number(match[2]) * 1024;
    }
    return out;
  } catch {
    return {};
  }
}

export function parseJournal(output: string, limit: number): LogLine[] {
  const lines: LogLine[] = [];
  for (const raw of output.split("\n")) {
    try {
      const entry = JSON.parse(raw);
      if (typeof entry.MESSAGE !== "string") continue; // binary payloads are not returned
      lines.push({
        at: new Date(Number(entry.__REALTIME_TIMESTAMP) / 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
        level: LEVELS[Number(entry.PRIORITY ?? 6)] ?? "info",
        message: redact(entry.MESSAGE).slice(0, 4000),
      });
    } catch {
      // skip malformed lines
    }
  }
  return lines.slice(-limit);
}

export function workerLogs(service: string, limit: number): LogLine[] {
  const unit = WORKER_LOG_UNITS[service];
  if (!unit) return [];
  const result = Bun.spawnSync(["journalctl", "--unit", unit, "--lines", String(Math.min(Math.max(limit, 1), 500)), "--output", "json", "--no-pager"], { timeout: 15_000 });
  return parseJournal(result.stdout.toString(), limit);
}

/** polkit allows `lab-control` to start exactly this unit; the unit itself runs `systemctl poweroff` as root. */
export async function triggerWorkerShutdown(): Promise<void> {
  const process = Bun.spawn(["systemctl", "start", "--no-block", SHUTDOWN_UNIT], { stdout: "ignore", stderr: "pipe" });
  const code = await process.exited;
  if (code !== 0) throw new Error(`systemctl start ${SHUTDOWN_UNIT} failed (${code}): ${await new Response(process.stderr).text()}`);
}

export function secretsPresent(secretsDir: string): Record<string, boolean> {
  const has = (name: string) => existsSync(`${secretsDir}/${name}`);
  return {
    mtls_ca: has("ca.crt"),
    mtls_control_client: has("control-client.crt") && has("control-client.key"),
    operator_credential: has("operator-credential"),
    hf_token_for_metadata: has("hf-token"),
    search_api_key: has("search-api-key"),
  };
}
