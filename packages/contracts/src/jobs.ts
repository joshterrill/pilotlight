import { Type as T, type Static } from "@sinclair/typebox";
import { IsoTime, JobState, JobType, Nullable, StringEnum } from "./common.ts";

export const JobProgress = T.Object({
  phase: Nullable(T.String()),
  bytes_done: Nullable(T.Number()),
  bytes_total: Nullable(T.Number()),
  bytes_per_second: Nullable(T.Number()),
  eta_seconds: Nullable(T.Number({ description: "Only when total and rate are known" })),
});
export type JobProgress = Static<typeof JobProgress>;

export const JobEvent = T.Object({
  seq: T.Integer(),
  at: IsoTime,
  level: StringEnum(["info", "warning", "error"]),
  message: T.String(),
});
export type JobEvent = Static<typeof JobEvent>;

export const Job = T.Object({
  job_id: T.String(),
  type: JobType,
  state: JobState,
  owner: T.String(),
  created_at: IsoTime,
  started_at: Nullable(IsoTime),
  finished_at: Nullable(IsoTime),
  duration_seconds: Nullable(T.Number()),
  profile_id: Nullable(T.String()),
  repo_id: Nullable(T.String()),
  revision: Nullable(T.String()),
  progress: Nullable(JobProgress),
  error: Nullable(T.Object({ code: T.String(), message: T.String() })),
  cancelable: T.Boolean(),
});
export type Job = Static<typeof Job>;

export const JobDetail = T.Composite([Job, T.Object({ events: T.Array(JobEvent) })]);
export type JobDetail = Static<typeof JobDetail>;

export const JobListQuery = T.Object({
  state: T.Optional(JobState),
  type: T.Optional(JobType),
  cursor: T.Optional(T.String({ maxLength: 64 })),
  limit: T.Optional(T.Integer({ minimum: 1, maximum: 200 })),
});

export const JobListResponse = T.Object({ items: T.Array(Job), next_cursor: Nullable(T.String()) });
export type JobListResponse = Static<typeof JobListResponse>;

export const JobAccepted = T.Object({
  job_id: T.String(),
  state: JobState,
  type: JobType,
  status_url: T.String(),
});
export type JobAccepted = Static<typeof JobAccepted>;
