# Implementation status

Last updated 2026-12-06. This file separates what exists, what was verified locally, and what has never been
run. Nothing in this repository has been deployed to AWS, and no model has been loaded on a GPU.

## Verified locally (2026-12-06, macOS arm64)

| Check | Result |
|---|---|
| `bun test` — contracts, db, control plane, gateway, dashboard units, worker tools, init/start-worker scripts, policy | 596 passed |
| `uv run pytest` (gpu) — ledger, idle guard, supervisor, adapters, downloader, real mTLS | 160 passed (one test is flaky, see below) |
| `terraform test` — mocked AWS provider, plan only | 28 passed |
| Playwright — dashboard in headless Chromium against the mock control plane | 26 passed |
| Cross-language wire test — TypeScript clients ↔ Python supervisor over real mTLS (mock engine) | 4 passed (in the 596) |
| `tsc`, `vue-tsc`, `ruff`, `terraform fmt/validate`, `tflint`, `shellcheck` | clean |
| `scripts/build-release.sh` | builds a deterministic ~104 MB bundle (linux-x64 binaries cross-compiled) |
| `scripts/resolve-versions.sh --write` | resolved 6 image digests and 4 model revisions from public metadata |
| `init.sh`, `start-worker.sh`, `gen-certs.sh` | exercised under bash 3.2; certs checked with OpenSSL 4.1 and LibreSSL 3.3 |

Every test double is labelled a mock in its file header. The inference engine in all tests is a canned fake:
no test here shows that any model loads, generates, or calls tools.

### Lifecycle scenarios (SPEC §17.1)

| IDs | Where | Level |
|---|---|---|
| L01 L02 L03 L04 L05 L06 L07 L09 L10 L11 L17 L18 L20 L22 L24 | `gpu/tests/test_lifecycle.py` | real SQLite ledger + guard, fake monotonic clock |
| L03 L05 L08 L17 L22 | `gpu/tests/test_supervisor.py` | supervisor against a mock engine over loopback HTTP |
| L12 L13 L19 L22 L23 | `apps/control-plane/src/wake.test.ts` | wake coordinator against mock EC2/GPU |
| L03 L14 L23 L25 | `apps/control-plane/src/api.test.ts`, `reconcile.test.ts` | management API against mock EC2/GPU |
| L05 L12 L13 L14 L15 | `apps/inference-gateway/src/gateway.test.ts` | gateway + real control plane + mock GPU |
| L21 | `tests/unit/repo-policy.test.ts`, `infra/.../lab.tftest.hcl` | static: no `aws_ec2_instance_state`; release/settings not in user data |
| L16 | — | **not testable locally** (needs a real stop/start with a real EBS volume) |

§23.3 (worker shutdown and `start-worker.sh`): API behaviour in `api.test.ts`, the script in
`tests/unit/start-worker.test.ts`, the UI in `tests/e2e/zz-worker-shutdown.e2e.ts`. The real stop/start is
unverified.

## Not verified — needs AWS or a GPU

None of these has been run. Each is a real risk until it is.

- **`terraform apply`** against a real account; real AMI IDs; the two SSM public-parameter names `init.sh`
  uses to look up AMIs (the Deep Learning AMI name for Ubuntu 24.04 is a best guess with a manual fallback).
- **Host provisioning** (`cloud-init/`, `scripts/host/*.sh`, every systemd unit, polkit rules, nftables rules):
  written and shellchecked, never executed on Ubuntu. Expect first-boot fixes.
- **The real 900-second shutdown**: `systemctl poweroff` from the guard → EC2 `stopped`. `tests/aws/idle-shutdown.sh` exists for this.
- **Capacity options** (`./init.sh --stage capacity`): tested against canned AWS answers only. The real
  `describe-instance-types`, `describe-instance-type-offerings`, `describe-regions` and Service Quotas
  responses, the hand-off from a failed `make apply`, and running in one region with the S3 buckets left in
  another have not been exercised.
- **Dashboard access, all three modes** ([ADR 0009](adr/0009-dashboard-access-modes.md)). `private`: the SSM
  port-forward to the loopback listener. `public`: the Elastic IP association and Route 53 record, Caddy from
  Ubuntu's archive (`Caddyfile` was not even parsed by a Caddy binary), Let's Encrypt issuance, the nftables
  rule admitting Caddy. `vpn`: Tailscale enrollment, Serve, identity-header stripping. Switching between
  modes on a live host is also untested.
- **Every engine**: no vLLM, SGLang or llama.cpp container has been started. Launch flags come from the docs
  listed below; none has been confirmed on Blackwell hardware. `--cap-drop ALL` with the NVIDIA runtime is untested.
- **The primary checkpoint's offline load.** The model card passes the Hub repo ID to the image's `PROFILE=`
  entrypoint and documents no local-path option. The profile is blocked on exactly this (SPEC §7.1).
- **Throughput.** No benchmark has run. There is no measured tokens/second figure and no claim about the 100 tok/s target.
- **OpenCode**: configs validate against the vendored V2 JSON schema; no OpenCode binary has run them.
  Permission action names for MCP tools, `{env:NAME}` in MCP environment and `/etc/opencode` precedence are from docs only.
- **Sandbox image**: Docker was not available; the image has never been built.
- **SearXNG, Playwright MCP, Tavily/Exa**: configured, never run against the real services.
- **Backups and restore** against real S3; EBS snapshot/restore; instance replacement with volume re-attach.

## What you must do before the first model loads

Every profile in `models/catalog.yaml` ships `enabled: false` with its blockers listed (the dashboard shows
them). Digests and revisions are pinned, but pinned is not verified. For the primary profile:

1. Audit the `ghcr.io/local-inference-lab/vllm` image entrypoint at the pinned digest: does `PROFILE=qwen38-flash-next`
   load from a read-only local cache with `HF_HUB_OFFLINE=1`? If not, switch its runtime profile to `launch_mode: serve`.
2. Download the weights (`lab model plan`, `lab model download`) — about 95 GiB.
3. Smoke-test on the GPU, record measured VRAM, host RAM and verified context in the catalog.
4. In one reviewed commit: set `hardware_verified: true` for the image, clear the blockers, set `enabled: true`.

Sandbox tool versions in `config/versions.lock.yaml` (`tools:`) are null; `lab sandbox build` refuses to run
until you pin them. The host has no Bun or OpenCode until then, so `lab opencode` cannot start a session.

## Implemented differently from the specification

| Spec | Here | Why |
|---|---|---|
| Access only through Tailscale Serve; "no public application ports" | `access_mode`: `private` (default, SSM port-forward), `public` (HTTPS on your domain, ports 80/443 open on the worker), `vpn` (Tailscale as specified) | requested: Tailscale must not be a prerequisite. ADR 0009 |
| Idle guard "runs with only the privileges required to invoke poweroff" | root service with systemd sandboxing, fixed `systemctl` calls only | it must also stop the engine unit and read `/proc`; capability bounding was left off because it could not be tested |
| mTLS role from "host certificates" | role = client certificate Common Name, captured by a small uvicorn protocol subclass | uvicorn does not expose the peer certificate to the app |
| GPU notifies the worker before shutdown | the worker observes `draining`; the GPU reports the reason of its previous boot on the next one | the worker's security group has no inbound rule to notify through |
| `model_catalog`, `runtime_profiles`, `manifests` tables | version-controlled YAML and manifest files on the model volume | one source of truth; the disk is authoritative |
| Exact-tokenizer context budgeting | conservative byte-based estimate, labelled estimated; real counts from engine `usage` | tokenizer files are not on the worker |
| `streaming keepalive comments during cold start` | none sent; long client timeouts instead | SDK compatibility unverified (spec says not to without verification) |
| Signed release bundle | content-addressed by SHA-256, pinned through Terraform, verified before unpack | the pinned digest is the trust anchor; no separate signature |
| Spot adapter, Ollama adapter, Qdrant, Neo4j, Prometheus/Grafana, Docling, Firecrawl, Cost Explorer sync | not implemented | all optional in the spec |
| GPU units under `worker/services/` | `gpu/services/` | they are GPU units |
| `README` carries every runbook command | minimal README; runbooks in `docs/` | requested |

Known flaky test: `test_L24_concurrent_admission_and_guard_never_lose_an_accepted_request` fails in roughly 1
run in 12. The fake clock can pass the test lease's 24-hour TTL while its thread waits for the SQLite lock, so
the lease expires (correctly) before the test releases it. The ledger is behaving as designed; the test's TTL
is too short for how fast it advances time.

Known gaps: no dashboard control for a workspace's `task continue` (CLI only); model "fit" is never predicted
(only disk fit); search filters are format and license only; `fixed_monthly` costs omit snapshots.

## References consulted (2026-12-06)

Read through a fetch tool, not independently verified: OpenCode providers/config/permissions/MCP/compaction
docs and `config.json` schema (V2); the two NVIDIA model cards; the SGLang Qwen3.8 cookbook (its per-cell
commands are rendered client-side and could not be read); Tailscale Serve docs; AWS G7e and R8i pages.
**Not read:** the Axel Labs post [R1] (it informs no code here), and R4, R5, R11, R13–R17 (written from
general knowledge of those tools; verify against current docs before relying on details).
