#!/usr/bin/env bash
set -Eeuo pipefail

die() {
  printf 'lab-sandbox: %s\n' "$*" >&2
  exit 64
}

: "${LAB_WORKSPACE:?lab-sandbox: LAB_WORKSPACE is not set}"
: "${LAB_WORKSPACE_DIR:?lab-sandbox: LAB_WORKSPACE_DIR is not set}"

[[ "${LAB_WORKSPACE}" =~ ^[a-z0-9][a-z0-9-]{1,39}$ ]] || die "invalid workspace name"

# With rootless Docker, container uid 0 is the unprivileged host user; that mapping has to be acknowledged
# explicitly by the host wrapper instead of being assumed.
if [[ "$(id -u)" -eq 0 && "${LAB_SANDBOX_ROOTLESS:-0}" != "1" ]]; then
  die "refusing to run as uid 0 (set LAB_SANDBOX_ROOTLESS=1 only under a rootless runtime)"
fi

for socket in /var/run/docker.sock /run/docker.sock /run/podman/podman.sock; do
  [[ ! -e "${socket}" ]] || die "container runtime socket ${socket} is mounted"
done

[[ -d "${LAB_WORKSPACE_DIR}" && -w "${LAB_WORKSPACE_DIR}" ]] || die "workspace ${LAB_WORKSPACE_DIR} is missing or not writable"

# The root filesystem is read-only: everything writable lives in the bound home, the workspace or tmpfs.
export HOME="${HOME:-/home/agent}"
[[ -w "${HOME}" ]] || die "home directory ${HOME} is not writable"
export CARGO_HOME="${HOME}/.cargo"
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-2}"
export UV_CACHE_DIR="${HOME}/.cache/uv"
export npm_config_cache="${HOME}/.cache/npm"
export BUN_INSTALL_CACHE_DIR="${HOME}/.cache/bun"
export TMPDIR="${TMPDIR:-/tmp}"

cd "${LAB_WORKSPACE_DIR}"
exec "$@"
