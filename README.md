# Pilotlight

A self-hosted LLM lab on AWS: one always-on CPU worker (OpenCode, dashboard, inference gateway) and one
on-demand GPU that starts when an inference request arrives and powers itself off after becoming idle.

## Setup

```bash
./init.sh
```

One interactive script. It asks for everything, shows the default for each answer, and saves your answers in
`.lab/config.env` (git-ignored) so it can be re-run:

It writes `infra/environments/lab/terraform.tfvars`. It never creates instances.

```bash
./init.sh --stage secrets     # re-run one stage
./init.sh --no-aws            # write config only; no AWS or Terraform calls
./init.sh --defaults          # non-interactive: defaults + LAB_INIT_<NAME>=... (e.g. LAB_INIT_GPU_INSTANCE_TYPE)
```

## Dashboard access

`./init.sh` asks how you want to reach the dashboard (`access_mode`). Only `vpn` involves Tailscale.

`private` and `public` sign in with a password that `./init.sh` generates and stores in SSM (`vpn` uses your
tailnet identity and keeps the password as a fallback):

```bash
aws ssm get-parameter --with-decryption --query Parameter.Value --output text \
  --name /<project>/<environment>/worker/operator-credential

terraform -chdir=infra/environments/lab output dashboard_url            # public, vpn
terraform -chdir=infra/environments/lab output dashboard_port_forward   # private: run it, open http://localhost:8080
```

## Deploy

```bash
make preflight     # read-only: quotas, offerings, AMIs, secrets; offers alternatives if the GPU type cannot be used
make release       # build the bundle, upload it under its SHA-256, pin it for Terraform
make plan          # review
make apply         # asks you to type the environment name — costs start here
make verify        # read-only checks over SSM; does not start the GPU
```

Then enable a model profile and load it: [`docs/deploy.md`](docs/deploy.md).

## Operate

| Command | Effect |
|---|---|
| `make status` | lab state; never starts the GPU |
| `make gpu-start [PROFILE=id]` / `make gpu-stop` | start (paid) / gracefully drain and stop |
| `./start-worker.sh` | start the worker after "Shut down worker" in the dashboard; never touches the GPU |
| `./init.sh --stage capacity` | no capacity, or quota too low: look up other zones, GPU types and regions you can use, and switch to one |
| `make deploy` | roll a new release to the worker; the GPU picks it up at its next boot |
| `make logs SERVICE=supervisor` | bounded, redacted service logs |
| `make backup` / `scripts/restore.sh` | SQLite online backup to S3 / verify and restore |
| `make destroy-plan` | show what a destroy would remove (data volumes and buckets are protected) |
| `scripts/stop-gpu.sh --ec2` | emergency EC2 stop if the lab's own controls are broken |

## Test

```bash
make test       # TypeScript + Python + Terraform (mocked provider). Never touches AWS.
make test-e2e   # dashboard in a real browser against a labelled mock control plane
make lint
```
