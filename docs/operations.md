# Operations

`lab …` commands run on the worker (SSM session). `make …` and `scripts/…` run on your machine.

## Start the worker after a dashboard shutdown

```bash
# From the repository root, using the deployed lab's AWS credentials:
./start-worker.sh
```

It reads the worker's instance ID from Terraform state, checks your account and the instance's tags, starts
it if stopped, waits for EC2 status checks, and tells you honestly whether it could verify the dashboard. It
does not run Terraform apply and never starts the GPU. Open sessions are not resumed: reconnect with
`sudo lab opencode --workspace NAME`.

## Stop the GPU when the lab's controls are broken

1. `scripts/stop-gpu.sh --ec2` (a normal StopInstances), or
2. EC2 console → Instances → the `…-gpu` instance → Instance state → **Stop instance**. Never *Terminate*.

The model volume is a separate EBS volume and is unaffected either way.

## Is the GPU going to stop?

```bash
lab status                                   # idle reason and countdown, from the worker's last observation
# on the GPU, over SSM:
sudo PYTHONPATH=/opt/lab/current/gpu python3 -m supervisor.ledger_cli status
systemctl status lab-idle-guard
```

If `lab-idle-guard` is not active, the GPU will not stop itself: fix it or stop the instance by hand.

## A model will not load

`lab jobs <id>` shows the error; `lab logs engine` shows the container's output. After a failed switch the
previous model is restored once and the original error stays visible. `nvidia-smi` on the GPU over SSM shows
what is in VRAM. A profile that fails needs its catalog entry fixed, not a retry loop.

## Rotate credentials

| What | How |
|---|---|
| mTLS certificates | move `.lab/pki` aside, `./init.sh --stage secrets` (answer yes to replace). Then on each running host run `sudo /usr/local/sbin/lab-bootstrap startup` to re-read them, and on the GPU also `sudo systemctl restart lab-gpu-supervisor` (it loads its server certificate at start). A stopped GPU picks them up at its next boot |
| Hugging Face / Tailscale key | `./init.sh --stage secrets`, replace that one |
| Workspace inference token | `lab workspace` → rotate over the admin socket (`POST /api/v1/workspaces/NAME/token`); update the workspace's token file |
| Operator password | `./init.sh --stage secrets`, answer yes to replace `worker/operator-credential`, then `make deploy`; existing sessions are revoked when lab-control restarts |

Certificates are valid for 825 days. If they expire, both hosts are still reachable over SSM; rotate as above.

## Storage

`lab model status` shows the last known inventory and free space; the dashboard alerts above 90%. Delete
models from the dashboard (a loaded or selected model cannot be deleted). Partial downloads are kept for
resume until deleted.

## Replace an instance, keep the data

Data volumes are independent resources. Changing `worker_ami_id`/`gpu_ami_id` or an instance type in
`terraform.tfvars` makes Terraform replace or resize the instance and re-attach the same volume; the host
finds it by volume ID and mounts it without formatting. Check the plan shows the `aws_ebs_volume` resources
unchanged. A larger instance type needs quota and capacity: run `make preflight` first.

To restore a volume from a snapshot: create the volume in the same AZ, `terraform import` it in place of the
old one (`module.storage.aws_ebs_volume.gpu_models`), apply.

## Change how the dashboard is reached

```bash
./init.sh --stage settings      # choose private, public or vpn
./init.sh --stage secrets       # vpn only: register a Tailscale auth key
make plan && make apply         # public adds an Elastic IP and opens 80/443; leaving public removes them
make deploy                     # the worker installs or removes Caddy / Tailscale to match
```

The password does not change with the mode.

## Re-enroll Tailscale (vpn access)

Remove the old machine in the Tailscale admin console, register a new auth key
(`./init.sh --stage secrets`), then `make deploy`: a worker that is logged out enrolls again with the new key.

## Capacity or quota failure on start

The dashboard and `lab status` show the reason (`capacity_unavailable`, `quota_exceeded`); `make apply` explains
the same errors when they come from Terraform. Nothing is retried or substituted automatically. To see what
you could use instead:

```bash
./init.sh --stage capacity
```

It looks up (read-only) other zones in the region, other NVIDIA GPU instance types, and other regions that
offer the GPU type, keeps the ones your account's quota covers, and switches to the one you pick. AWS has no
way to check on-demand capacity in advance, so a listed option can still fail to start.

| You pick | What it takes |
|---|---|
| another GPU type | `make plan && make apply`. If the GPU instance already exists Terraform changes its type in place and may start it; it stops itself again after the idle cutoff |
| another zone or region, before the first `make apply` | nothing more: `make preflight`, then carry on |
| another zone or region, once deployed | not offered: volumes and the subnet are tied to the zone. Remove the lab first (`scripts/destroy-lab.sh --help`) |
| another region | secrets are per region, so the wizard registers them again; the S3 buckets stay where they were created |

Quota too low for everything you want: request an increase (Service Quotas → EC2 → Running On-Demand G and VT
instances).

## Backups

Daily on the worker (`lab-backup.timer`): SQLite online backups of the control and research databases plus
each workspace's findings, checkpoints and experiments, to the backup bucket. `scripts/restore.sh --list`,
`scripts/restore.sh <name>` (fetch, checksum, integrity-check beside live data), add `--apply` to swap them
in. Model weights are not backed up; they can be downloaded again.

## Decommission

`make destroy-plan`, then `scripts/destroy-lab.sh --help`. Data volumes are snapshotted and kept unless you
add `--delete-data`. Buckets and snapshots are never deleted by a script; remove them by hand, and delete
`.lab/` and `infra/bootstrap/terraform.tfstate` last.

## Lost bootstrap state

`infra/bootstrap/terraform.tfstate` records the three buckets. If it is lost, re-import them:
`terraform -chdir=infra/bootstrap import aws_s3_bucket.state <name>` (and the two in `module.artifacts`).
