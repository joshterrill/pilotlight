/** Append-only: add a new entry, never edit an applied one. */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE instances (
    role TEXT PRIMARY KEY CHECK (role IN ('worker', 'gpu')),
    instance_id TEXT, instance_type TEXT, availability_zone TEXT, private_ip TEXT,
    ec2_state TEXT NOT NULL, launch_time TEXT, observed_at TEXT NOT NULL
  );
  CREATE TABLE observations (
    kind TEXT PRIMARY KEY, observed_at TEXT NOT NULL, boot_id TEXT, sequence INTEGER, body TEXT NOT NULL
  );
  CREATE TABLE desired_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    profile_id TEXT, repo_id TEXT, revision TEXT,
    last_loaded_profile_id TEXT, last_loaded_repo_id TEXT, last_loaded_revision TEXT,
    last_stop_reason TEXT, last_stop_at TEXT, updated_at TEXT
  );
  INSERT INTO desired_state (id) VALUES (1);

  CREATE TABLE jobs (
    job_id TEXT PRIMARY KEY, type TEXT NOT NULL, state TEXT NOT NULL, owner TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE, params TEXT NOT NULL,
    profile_id TEXT, repo_id TEXT, revision TEXT,
    progress TEXT, error TEXT, result TEXT, gpu_submitted INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT
  );
  CREATE INDEX jobs_state ON jobs (state, created_at);
  CREATE TABLE job_events (
    job_id TEXT NOT NULL REFERENCES jobs (job_id) ON DELETE CASCADE,
    seq INTEGER NOT NULL, at TEXT NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL,
    PRIMARY KEY (job_id, seq)
  );

  CREATE TABLE wake_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    phase TEXT NOT NULL DEFAULT 'idle', attempt_id TEXT, started_at TEXT,
    start_calls INTEGER NOT NULL DEFAULT 0, error_code TEXT, error_message TEXT, updated_at TEXT
  );
  INSERT INTO wake_state (id) VALUES (1);
  CREATE TABLE demands (
    demand_id TEXT PRIMARY KEY, kind TEXT NOT NULL, request_id TEXT NOT NULL, workspace TEXT,
    state TEXT NOT NULL, created_at TEXT NOT NULL, deadline_at TEXT NOT NULL, error_code TEXT
  );
  CREATE INDEX demands_state ON demands (state);
  CREATE TABLE worker_shutdown (
    id INTEGER PRIMARY KEY CHECK (id = 1), requested_at TEXT NOT NULL, actor TEXT NOT NULL
  );

  CREATE TABLE inference_requests (
    request_id TEXT PRIMARY KEY, workspace TEXT, profile_id TEXT, revision TEXT, engine TEXT,
    boot_id TEXT, model_epoch INTEGER, ingress_at TEXT NOT NULL, status TEXT NOT NULL, http_status INTEGER,
    admitted INTEGER NOT NULL DEFAULT 0, error_code TEXT,
    prompt_tokens INTEGER, cached_tokens INTEGER, completion_tokens INTEGER, reasoning_tokens INTEGER,
    wake_seconds REAL, queue_seconds REAL, ttft_seconds REAL, backend_ttft_seconds REAL,
    decode_seconds REAL, total_seconds REAL, decode_tokens_per_second REAL
  );
  CREATE INDEX inference_requests_ingress ON inference_requests (ingress_at);

  CREATE TABLE metrics_samples (
    source TEXT NOT NULL, resolution INTEGER NOT NULL, t INTEGER NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY (source, resolution, t)
  ) WITHOUT ROWID;
  CREATE TABLE cost_intervals (
    id INTEGER PRIMARY KEY, role TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT,
    start_estimated INTEGER NOT NULL DEFAULT 0, end_estimated INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX cost_intervals_role ON cost_intervals (role, started_at);

  CREATE TABLE audit_events (
    id INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
    outcome TEXT NOT NULL, request_id TEXT, details TEXT
  );
  CREATE TABLE workspace_registry (
    name TEXT PRIMARY KEY, created_at TEXT NOT NULL, token_hash TEXT NOT NULL,
    pinned_profile_id TEXT, session_state TEXT, last_checkpoint_at TEXT
  );
  CREATE TABLE operator_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, identity TEXT NOT NULL, expires_at TEXT NOT NULL);

  CREATE TABLE model_plans (plan_id TEXT PRIMARY KEY, expires_at TEXT NOT NULL, body TEXT NOT NULL);
  CREATE TABLE hf_cache (key TEXT PRIMARY KEY, fetched_at TEXT NOT NULL, body TEXT NOT NULL);
  CREATE TABLE log_cache (
    service TEXT NOT NULL, seq INTEGER NOT NULL, at TEXT, level TEXT NOT NULL, message TEXT NOT NULL,
    cached_at TEXT NOT NULL, PRIMARY KEY (service, seq)
  );
  CREATE TABLE alerts (
    code TEXT PRIMARY KEY, severity TEXT NOT NULL, message TEXT NOT NULL, raised_at TEXT NOT NULL
  );
  CREATE TABLE benchmarks (
    benchmark_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, completed_at TEXT NOT NULL, body TEXT NOT NULL
  );
  `,
];
