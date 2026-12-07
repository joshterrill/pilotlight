import type { Ec2State, JobState, ModelState, ServiceState } from "@lab/contracts";

export type Tone = "ok" | "warn" | "bad" | "info" | "neutral";

export function ec2Tone(state: Ec2State): Tone {
  if (state === "running") return "ok";
  if (state === "pending" || state === "stopping") return "info";
  if (state === "stopped") return "neutral";
  return state === "unknown" ? "warn" : "bad";
}

export function serviceTone(state: ServiceState): Tone {
  if (state === "ready") return "ok";
  if (state === "failed") return "bad";
  return state === "offline" ? "neutral" : "info";
}

export function modelTone(state: ModelState): Tone {
  if (state === "ready") return "ok";
  if (state === "failed") return "bad";
  return state === "none" || state === "verified" ? "neutral" : "info";
}

export function jobTone(state: JobState): Tone {
  if (state === "succeeded") return "ok";
  if (state === "failed" || state === "interrupted") return "bad";
  if (state === "canceled") return "neutral";
  return state === "cancel_requested" ? "warn" : "info";
}
