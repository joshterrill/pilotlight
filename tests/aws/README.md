# Real-cloud acceptance tests

Nothing in this directory runs in CI or from `make test`. These scripts use a deployed lab, cost money and
are run by hand, one at a time, after reading them. Each one prints what it will do and asks first.

| Script | Proves | Cost |
|---|---|---|
| `idle-shutdown.sh` | L01/L02/L03/L11: the GPU powers itself off 900 s after its last work, with the dashboard polling and (optionally) the worker stopped; EC2 ends `stopped`, volumes intact | ~25 min of GPU time |
| `worker-stop-start.sh` | §23.3: dashboard shutdown reaches `stopped` (not terminated); `./start-worker.sh` brings back the same instance, volumes and services; the GPU is not started | a few minutes of worker downtime |

Record the output of every run in `docs/implementation-status.md` with the date, release hash and instance
IDs. A test that has not been run is recorded as "not verified", never as passed.
