# Sandbox policy

What each control enforces, where it lives, and what it does not cover. The sandbox bounds agent-generated
code; it is not VM isolation (SPEC §9.1). Hostile kernel-level code needs a separate disposable VM.

| Control | Enforced by | Residual risk |
|---|---|---|
| No privilege inside the container | `compose.yaml`: non-root `user`, `cap_drop: [ALL]`, `no-new-privileges`, runtime-default seccomp and AppArmor | A kernel or runtime escape bug. Rootless runtime limits the blast radius to the `lab-agent` UID. |
| Read-only base | `read_only: true`; writable paths are the workspace binds, the session home and bounded tmpfs | The agent can fill its own workspace volume; disk alerts catch it, quotas do not exist. |
| Resource caps | `cpus: 1.5`, `mem_limit`/`memswap_limit: 8g`, `pids_limit: 512`, tmpfs sizes, `CARGO_BUILD_JOBS=2` | Disk I/O is not throttled. A busy sandbox can still slow the 2-vCPU worker. |
| No container runtime access | No socket is mounted; `entrypoint.sh` refuses to start if one is present | None beyond runtime bugs. |
| Workspace scope | Only this workspace's `workspaces/`, `knowledge/`, `cache/` and `sessions/` directories are bound; tools take the workspace from the environment, never from an argument | Workspaces share one host UID outside the container. The trusted host profile relies on file permissions and OpenCode rules instead. |
| Agent cannot loosen its own rules | The generated `opencode.json` is mounted read-only at `/etc/opencode`, OpenCode's highest-precedence location. Its host path must be outside every read-write bind (default `/run/lab/opencode/<workspace>.json`) | Relies on OpenCode honouring system config precedence as documented; not verified against a running binary. |
| Blocked destinations | `blocked-cidrs.txt`, applied by `scripts/host/configure-firewall.sh` in the kernel, and mirrored by `worker/tools/lib/net-guard.ts` (a test keeps the two lists equal) | The firewall rules live outside this directory and must exist for the bridge and for the `lab-agent` UID (rootless runtimes emit traffic as that UID). Until they do, only the tool-level guard applies and arbitrary sandbox code is not covered. |
| No network for untrusted binaries | `sandbox-isolated` service: `network_mode: none`, workspace bind only, no gateway token, no session data | It is a separate run started by the operator; the agent session cannot move itself into it. |
| IMDS and GPU unreachable | 169.254.0.0/16 and 10.0.0.0/8 are in the blocked list; EC2 metadata hop limit is 1 | Same dependency on the host firewall as above. |
| Inference only through the gateway | Token is scoped to the chat route; provider policy denies every provider but `lab` | Public HTTPS egress in the coding profile could reach a hosted model API if the agent had a key for one. It has none, and none may be placed in a workspace. |
| Tool secrets stay with the tools | `lab_artifact_run` strips the gateway token and search keys from the environment of commands it starts; returned text is redacted | Hosted search keys (Tavily/Exa) would still sit in the tool process, which agent code in the same container can inspect. `compose.yaml` therefore does not pass them: inside the sandbox only local SearXNG is available. |
| Browser | Playwright MCP runs only in the container: `--isolated` (no profile on disk, no operator cookies), `--no-webmcp`, screenshots to files | `--no-sandbox` is required because the container drops the privileges Chromium's own sandbox needs; the container is the boundary. |

## User IDs

The image creates `agent` (10001:10001) and `compose.yaml` runs as `LAB_SANDBOX_UID:LAB_SANDBOX_GID`.
The bound directories must be writable by that ID *as seen inside the container*:

- rootless Podman: run with `--userns=keep-id` and set the IDs to `lab-agent`'s;
- rootless Docker: container uid 0 is the host `lab-agent`; set `LAB_SANDBOX_UID=0`, `LAB_SANDBOX_GID=0` and
  `LAB_SANDBOX_ROOTLESS=1` (the entrypoint refuses uid 0 without that acknowledgement).

The host wrapper owns this choice. Neither mapping has been exercised yet.

## Files

- `blocked-cidrs.txt`: the destination block list (single source for the firewall).
- `../compose.yaml`, `../Dockerfile`, `../entrypoint.sh`: the controls above.
- `../Dockerfile.security`: optional, individually pinned security-research tools; never part of the base image.
