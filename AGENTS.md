# Working in this repository

Rules for anyone (human or coding agent) changing this code.

- **Tests never touch AWS.** `make test` uses fake `aws`/`terraform` executables, a mocked Terraform provider and
  in-memory fakes. Anything that needs a real account lives in `tests/aws/` and runs only by hand.
- **Write the test first.** The lifecycle tests carry the specification's IDs (L01–L25). Do not weaken one to
  make a change pass; if a requirement changed, say so in an ADR.
- **The GPU stops itself.** `gpu/idle_guard` and `gpu/supervisor/ledger.py` use the Python standard library only,
  decide from a monotonic clock under one SQLite write lock, and must keep working with the worker and
  supervisor dead. Reads (status, metrics, listings) must never take a lease or move the idle timer.
- **Only the wake coordinator starts the GPU** (`apps/control-plane/src/wake.ts`). Nothing else may call
  StartInstances; read paths must not reach EC2 or the GPU at all.
- **No secrets in the repo, Terraform state, user data or logs.** Secrets are registered by `./init.sh` into SSM
  and read on the hosts into files with a narrow owner.
- **No free-form execution.** Engine flags, images and paths come from the catalog, runtime profiles and the
  version lock, through typed settings. Commands are argument arrays, never shell strings.
- **Do not claim what was not run.** `docs/implementation-status.md` separates implemented, locally verified,
  cloud verified and blocked. Keep it true.
- Shell must pass `shellcheck` and run under bash 3.2 for `init.sh` and `start-worker.sh` (macOS).
- One contract: request/response shapes live in `packages/contracts`; the Python side is checked against it by
  `tests/contract`. Change both sides together and regenerate fixtures
  (`cd gpu && UPDATE_CONTRACT_FIXTURES=1 uv run pytest tests/test_contract_fixtures.py`).
