# Architecture

Two EC2 instances in one subnet. The worker is the control plane and the only place agent code runs. The GPU
runs exactly one inference engine and decides for itself when to power off.

```mermaid
flowchart TD
  U[Operator browser] -->|SSM port-forward, Caddy HTTPS or Tailscale Serve| CP[lab-control :8080 loopback]
  A[OpenCode agent in sandbox] -->|OpenAI API, bearer token| GW[lab-gateway :8787]
  GW -->|Unix socket| CP
  CP -->|Describe / Start / Stop the one GPU| EC2[(EC2 API)]
  CP -->|mTLS, CN lab-control| SUP[lab-gpu-supervisor :9443]
  GW -->|mTLS, CN lab-gateway| SUP
  SUP -->|loopback| ENG[engine container]
  SUP --- LED[(ledger.sqlite)]
  GUARD[lab-idle-guard, root] --- LED
  GUARD -->|systemctl poweroff| OFF[EC2 stopped]
```

## Who owns what

| Fact | Authority |
|---|---|
| EC2 state | the EC2 API, observed by the worker's reconciler |
| Whether the GPU may stop; what counts as work | the GPU's ledger and idle guard |
| Readiness, loaded model, inventory on disk | the GPU supervisor |
| Desired model, jobs, history, budget, operator settings | the worker's SQLite database |

The worker keeps the last thing it observed with a timestamp. A stale observation is shown as stale; it is
never upgraded to "ready" and never read as "idle".

## The idle shutdown

Every piece of qualifying work on the GPU holds a **lease** in `ledger.sqlite`: an inference request (from
before it is forwarded until the engine has verifiably stopped), a download, a load, a benchmark, a bounded
bootstrap, a finite keep-alive. Status calls, metrics, health checks and a model merely sitting in VRAM hold
nothing.

`lab-idle-guard` ticks every 5 seconds. Under the same SQLite write lock that admission uses, it reconciles
leases whose owner died, and if there has been no lease for 900 seconds on the boot-time monotonic clock, it
closes admission and marks the host draining. Outside the lock it stops the engine and runs `systemctl
poweroff`; the instance's shutdown behaviour turns that into an EC2 **stop**. Because admission and the
decision share one lock, a request either gets its lease first (and the guard sees it) or gets a
pre-admission 503 — it is never accepted and then killed.

The guard needs only the Python standard library and the ledger file. It does not need the supervisor, the
worker, or the network.

## Waking

Only `apps/control-plane/src/wake.ts` calls `StartInstances`. An authenticated completion with a valid model
registers demand; concurrent demand shares one attempt (one start call). The coordinator waits for EC2, then
the supervisor, takes a short reservation, loads the desired model if it is not loaded, and releases waiters.
Capacity, quota, budget, boot-timeout and load failures are returned to the waiters and not retried. The
gateway retries exactly one case: an explicit pre-admission refusal from a draining GPU.

## Trust boundaries

| Identity | Can | Cannot |
|---|---|---|
| `lab-control` (worker) | call EC2 for the two lab instances, hold the control client cert, write the control DB | run agent code |
| `lab-gateway` (worker) | ask the control socket for a GPU, send chat completions with its own cert | reach AWS credentials, the control DB, or any supervisor route but inference |
| `lab-agent` / sandbox | call the gateway and local search; write its workspace | reach instance metadata, the admin API, the GPU, other workspaces |
| `lab-supervisor` (GPU) | admit work, start/stop two named unit types through polkit | use Docker, reach instance metadata, run arbitrary commands |
| `lab-downloader` (GPU) | write the weight cache; read the HF token as a systemd credential | anything else |
| engine container | read weights read-only on a network with no egress | reach the internet, metadata, or the HF token |

## Data

| Volume | Mount | Holds |
|---|---|---|
| worker data (250 GiB) | `/srv/lab` | `control/` database, `workspaces/`, `knowledge/`, `sessions/`, `cache/`, `backups/` |
| GPU models (1 TiB) | `/srv/models` | `hf-cache/`, `manifests/`, `jobs/`, `runtime-cache/` |

Both are separate EBS volumes found by volume ID, never formatted if they already hold a filesystem, and
protected from `terraform destroy`. Root volumes are disposable.

## Releases

`make release` builds one bundle and uploads it under its SHA-256. Terraform stores only a pointer
(`<prefix>/shared/release`). User data never changes between releases or settings, so rolling out code never
restarts or replaces an instance. The worker updates on `make deploy`; the GPU installs the pinned release
the next time it boots.
