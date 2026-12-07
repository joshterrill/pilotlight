# Deploy from a clean clone

Commands that cost money or change AWS are marked. Everything else is local or read-only.

## 1. Accounts

- **AWS**: an account where you can create VPC, EC2, IAM, S3 and SSM resources. Check the *Running On-Demand
  G and VT instances* vCPU quota in your region covers the GPU type (g7e.8xlarge needs 32). Quota increases
  can take days.
- **Dashboard access** — pick one; `./init.sh` asks:
  - `private` (default): nothing else to prepare. Install the
    [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html)
    for the AWS CLI; it carries the port-forward.
  - `public`: a domain (or subdomain) whose DNS you control. If it is in Route 53, note the hosted zone ID
    and the record is created for you; otherwise you add one A record after the apply.
  - `vpn`: Tailscale. In the admin console enable MagicDNS and HTTPS certificates (DNS page). Create a
    one-time, pre-approved auth key with a short expiry for the worker. Note your tailnet domain
    (`tailXXXX.ts.net`). In your tailnet policy, allow only your own user to reach the worker.
- **Hugging Face** (optional): a read-only token if you will use gated models.

## 2. Set up this clone

```bash
git clone <this repo> && cd <repo>
make doctor
./init.sh
```

Answer the prompts (Enter accepts the default shown). `init.sh` will ask before each of these:
confirming the AWS account, **creating three S3 buckets** [AWS], and **registering secrets in SSM** [AWS].
Secrets are typed with echo off and go straight to SSM; they are not written locally or to shell history.
The generated CA key stays in `.lab/pki/` — back it up or delete it.

For SSO profiles `init.sh` offers to run `aws sso login` when credentials are missing.

## 3. Price file (optional, recommended)

```bash
cp config/pricing.example.json config/pricing.json   # fill in current rates for your region
```

Without it the dashboard shows hours and tokens but no dollar figures, and no GPU budget can be set.

## 4. Check, build, plan

```bash
make test          # local only
make preflight     # [AWS, read-only]
make release       # [AWS: uploads one object] build + publish; writes release.auto.tfvars.json
make plan          # [AWS, read-only] read the whole plan
```

Expect about 40 resources: VPC, subnet, two security groups, two roles, two instances, two volumes, three
parameters. `public` access adds an Elastic IP, two inbound rules on the worker (80, 443) and, with a Route 53
zone, one DNS record.

## 5. Apply — costs start

```bash
make apply         # type the environment name to confirm
```

Both instances boot and provision themselves from the pinned release. The GPU is created running; when its
provisioning finishes it stops itself 15 minutes later. `terraform apply` does not wait for any of that.

```bash
make verify        # [AWS, read-only] does not start the GPU
make status
```

Open the dashboard:

| Access | How |
|---|---|
| `private` | run the command printed by `terraform -chdir=infra/environments/lab output -raw dashboard_port_forward`, then open `http://localhost:8080` |
| `public` | if you gave no Route 53 zone, first add an A record for your domain pointing at `terraform … output dashboard_public_ip`. Then open `output dashboard_url`. The certificate is issued on the first request after DNS resolves; allow a minute |
| `vpn` | open `output dashboard_url` from a device signed in to your tailnet as the operator login |

`private` and `public` ask for the operator password:

```bash
aws ssm get-parameter --with-decryption --query Parameter.Value --output text \
  --name /<project>/<environment>/worker/operator-credential
```

To change the access mode later: `./init.sh --stage settings`, `make plan && make apply`, `make deploy`.

## 6. First model

No profile is loadable out of the box. See "What you must do before the first model loads" in
[implementation-status.md](implementation-status.md). The mechanics:

```bash
aws ssm start-session --target <worker id>
lab model status
lab model plan nvidia/Qwen3.8-Flash-Next-FP4-Local   # read-only: revision, size, license, blockers
lab model download <plan-id>                         # [paid] starts the GPU, ~95 GiB
lab model load qwen-flash-primary                    # only once the profile is enabled
```

## 7. Agent session

```bash
sudo lab sandbox build                 # needs the tool versions pinned in config/versions.lock.yaml
sudo lab workspace create paper-review
sudo lab opencode --workspace paper-review --profile sandbox --task research
```

The session is pinned to the model that was active when it started. The first request wakes the GPU if it is
stopped; expect minutes, not seconds.

## 8. Prove the shutdown

```bash
LAB_AWS_TESTS_APPROVED=yes tests/aws/idle-shutdown.sh    # [paid, ~25 min]
```

Record the output in `implementation-status.md`.

## Updating

```bash
make release && make plan && make apply   # the plan should change only the release parameter
make deploy                               # worker now; GPU at its next boot
```

Changing an AMI, an instance type or user data restarts or replaces an instance — read the plan. A no-op
apply never starts a stopped GPU or a worker you shut down.
