# Troubleshooting

| Symptom | Likely cause | What to do |
|---|---|---|
| `make apply`: `InsufficientInstanceCapacity` / `VcpuLimitExceeded` | no capacity in that AZ / quota too low | wait and apply again, or `./init.sh --stage capacity` to pick another zone, GPU type or region that your account can use |
| Dashboard unreachable after apply | worker still provisioning | `aws ssm start-session --target <worker>` then `sudo journalctl -u lab-firstboot -n 200` |
| …with `public` access | DNS does not point at `dashboard_public_ip` yet, or the certificate could not be issued (Let's Encrypt must reach ports 80/443) | `make verify` names which; on the worker `sudo journalctl -u caddy -n 100` |
| …with `vpn` access | Tailscale not enrolled, or HTTPS not enabled on the tailnet | on the worker `sudo tailscale status`; `sudo tailscale serve status` |
| …with `private` access | no port-forward is running, or the Session Manager plugin is missing | run `terraform -chdir=infra/environments/lab output -raw dashboard_port_forward`, open `http://localhost:8080` |
| 403 `origin_not_allowed` over a port-forward | the local port is not 8080, so the browser's origin is not one the worker accepts | forward to local port 8080 (the `dashboard_port_forward` output does) |
| Sign-in: 429 `rate_limited` | five wrong passwords from your address in five minutes (or 50 from anyone, with `public` access) | wait five minutes; read the password again from SSM rather than retyping it |
| Dashboard: 403 `identity_not_allowed` | your Tailscale login is not in `operator_logins`, or you are on a tagged device (Serve sends no identity for those) | fix `operator_logins` via `./init.sh`, `make plan && make apply`, then `sudo lab-bootstrap startup` on the worker |
| Dashboard asks for a password | expected with `private` and `public` access, and over a port-forward in any mode | `aws ssm get-parameter --with-decryption --query Parameter.Value --output text --name <prefix>/worker/operator-credential` |
| GPU never leaves "bootstrapping" | first-boot script failed | on the GPU: `sudo journalctl -u lab-firstboot -n 200`; `cat /var/lib/lab/bootstrap-stage`. It stops itself after the bootstrap lease (30 min) + idle timeout regardless |
| GPU stopped during a long provision | the 45-minute pre-guard deadline or the bootstrap lease expired | start it from the dashboard; provisioning resumes (`lab-firstboot` runs until it completes once) |
| GPU will not stop | a lease is active, or the guard is down | `lab status` shows the reason; on the GPU `python3 -m supervisor.ledger_cli status` and `systemctl status lab-idle-guard`. Emergency: `scripts/stop-gpu.sh --ec2` |
| Request fails with 503 `admission_closed` and `Retry-After` | the GPU was draining at that instant | the gateway already retried once through a fresh start; retry later |
| Request fails with 409 `model_changed` | the lab's active model changed after this session started | start a new session: `sudo lab opencode --workspace NAME` |
| Request fails with 429 `task_budget_exceeded` | the workspace hit its per-task token/tool/time cap | checkpoint, then `lab task continue NAME` |
| Request fails with 400 `context_length_exceeded` | estimated prompt + output reserve exceeds the profile's context | compact, or move bulk content to artifacts and retrieve excerpts |
| Load job fails `profile_blocked` | the profile is not enabled, pinned or downloaded | the message lists the blockers; see implementation-status.md |
| Load job fails `load_timeout` / `engine_exited` | wrong flags, out of memory, incompatible image | `lab logs engine`; `nvidia-smi` on the GPU. The previous model is restored |
| Download fails `download_stalled` / `insufficient_disk` | network stall / not enough space after the reserve | start it again (it resumes); delete unused models |
| Volume did not mount; services refuse to start | attach race or wrong volume ID | on the host: `sudo /opt/lab/current/scripts/host/attach-data.sh <vol-id> <mount> <label>`; it never formats an existing filesystem |
| `./start-worker.sh`: account mismatch or missing state | wrong AWS profile, or this clone was never initialised against the deployment | `AWS_PROFILE=… ./start-worker.sh`; `terraform -chdir=infra/environments/lab init -backend-config=backend.hcl` |
| Costs panel shows no dollars | no rate file | create `config/pricing.json`, `make release`, deploy |
| `lab sandbox build` refuses | tool versions not pinned | fill `tools:` in `config/versions.lock.yaml` |

Cold start is minutes (instance boot, then loading ~100 GB of weights from EBS); steady-state throughput is a
separate number. Neither has been measured for this lab yet.
