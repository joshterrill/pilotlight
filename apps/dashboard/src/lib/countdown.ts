import type { StatusResponse } from "@lab/contracts";

/** Anchoring on local receipt time (not `observed_at`) keeps browser/server clock skew out of the result. */
export function liveSeconds(baseSeconds: number, receivedAtMs: number, nowMs: number, direction: "up" | "down"): number {
  const elapsed = Math.max(0, (nowMs - receivedAtMs) / 1000);
  return direction === "up" ? baseSeconds + elapsed : Math.max(0, baseSeconds - elapsed);
}

type IdleView = { ec2_state: StatusResponse["ec2_state"]; idle: Pick<StatusResponse["idle"], "remaining_seconds"> };

export function idleRemainingSeconds(status: IdleView, receivedAtMs: number, nowMs: number): number | null {
  if (status.ec2_state !== "running" || status.idle.remaining_seconds === null) return null;
  return liveSeconds(status.idle.remaining_seconds, receivedAtMs, nowMs, "down");
}
