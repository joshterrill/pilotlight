#!/usr/bin/env bash
RELEASE=/opt/lab/current
STATE_DIR=/var/lib/lab
SECRETS_DIR=/etc/lab/secrets
# shellcheck disable=SC1091
. /etc/lab/bootstrap.env

log() { echo "[lab-host] $*"; }
fail() { echo "[lab-host] ERROR: $*" >&2; exit 1; }
ok() { echo "ok    $*"; }
bad() { echo "FAIL  $*"; }

retry() {
  local attempts=$1 delay=$2 n=1
  shift 2
  until "$@"; do
    [ "$n" -lt "$attempts" ] || return 1
    sleep "$delay"
    n=$((n + 1))
  done
}

# cloud-init and unattended-upgrades hold the dpkg lock early in a boot.
apt_install() {
  export DEBIAN_FRONTEND=noninteractive
  retry 5 20 apt-get -o DPkg::Lock::Timeout=300 update -qq
  retry 5 20 apt-get -o DPkg::Lock::Timeout=300 install -y -qq --no-install-recommends "$@"
}

ensure_group() { getent group "$1" >/dev/null || groupadd --system "$1"; }
ensure_user() { # name [supplementary,groups]
  id "$1" >/dev/null 2>&1 || useradd --system --create-home --home-dir "/var/lib/$1" --shell /usr/sbin/nologin "$1"
  [ -z "${2:-}" ] || usermod --append --groups "$2" "$1"
}

parameter() {
  aws ssm get-parameter --region "$LAB_AWS_REGION" --with-decryption --name "$LAB_PARAMETER_PREFIX/$1" \
    --query Parameter.Value --output text 2>/dev/null || true
}

# install_secret <parameter> <destination> <owner:group> <mode> [required]
install_secret() {
  local value
  mkdir -p "$(dirname "$2")"
  value=$(parameter "$1")
  if [ -z "$value" ]; then
    [ "${5:-}" != required ] || fail "required secret $LAB_PARAMETER_PREFIX/$1 is not registered (run ./init.sh --stage secrets)"
    : >"$2"
  else
    (umask 077 && printf '%s\n' "$value" >"$2.new" && mv "$2.new" "$2")
  fi
  chown "$3" "$2"
  chmod "$4" "$2"
}

json() { python3 -c 'import json,sys; v=json.loads(sys.argv[1]).get(sys.argv[2], ""); print(",".join(v) if isinstance(v, list) else ("1" if v is True else "0" if v is False else v))' "$1" "$2"; }

render_lab_env() {
  local config topology release
  config=$(retry 30 5 parameter shared/config) && [ -n "$config" ] || fail "cannot read $LAB_PARAMETER_PREFIX/shared/config"
  topology=$(retry 30 5 parameter shared/topology) && [ -n "$topology" ] || fail "cannot read $LAB_PARAMETER_PREFIX/shared/topology"
  release=$(parameter shared/release)
  mkdir -p /etc/lab
  {
    echo "# Rendered by the lab host scripts from Parameter Store. Do not edit; change Terraform variables instead."
    echo "LAB_PROJECT=$(json "$config" project)"
    echo "LAB_ENVIRONMENT=$(json "$config" environment)"
    echo "LAB_AWS_REGION=$LAB_AWS_REGION"
    echo "LAB_IDLE_SECONDS=$(json "$config" idle_seconds)"
    echo "LAB_IDLE_OVERRIDE_APPROVED=$(json "$config" idle_override_approved)"
    echo "LAB_WAKE_DEADLINE_SECONDS=$(json "$config" wake_deadline_seconds)"
    echo "LAB_MODEL_LOAD_SECONDS=$(json "$config" model_load_seconds)"
    echo "LAB_LOAD_TIMEOUT_SECONDS=$(json "$config" model_load_seconds)"
    echo "LAB_DOWNLOAD_OVERALL_SECONDS=$(json "$config" download_overall_seconds)"
    echo "LAB_QUEUE_CAP=$(json "$config" queue_cap)"
    echo "LAB_PER_USER_CONCURRENCY=$(json "$config" per_user_concurrency)"
    echo "LAB_ACCESS_MODE=$(json "$config" access_mode)"
    echo "LAB_DASHBOARD_DOMAIN=$(json "$config" dashboard_domain)"
    echo "LAB_OPERATOR_LOGINS=$(json "$config" operator_logins)"
    echo "LAB_ALLOWED_ORIGINS=$(json "$config" allowed_origins)"
    echo "LAB_TAILNET_HOSTNAME=$(json "$config" tailnet_hostname)"
    echo "LAB_RELEASE_BUCKET=$(json "$config" release_bucket)"
    echo "LAB_BACKUP_BUCKET=$(json "$config" backup_bucket)"
    echo "LAB_GPU_SESSION_ALERT_HOURS=$(json "$config" gpu_session_alert_hours)"
    echo "LAB_ENABLE_SEARCH=$(json "$config" enable_search)"
    echo "LAB_WORKER_INSTANCE_ID=$(json "$topology" worker_instance_id)"
    echo "LAB_GPU_INSTANCE_ID=$(json "$topology" gpu_instance_id)"
    echo "LAB_WORKER_PRIVATE_IP=$(json "$topology" worker_private_ip)"
    echo "LAB_GPU_PRIVATE_IP=$(json "$topology" gpu_private_ip)"
    echo "LAB_GPU_API_PORT=$(json "$topology" gpu_api_port)"
    echo "LAB_GPU_URL=https://$(json "$topology" gpu_private_ip):$(json "$topology" gpu_api_port)"
    echo "LAB_PORT=$(json "$topology" gpu_api_port)"
    echo "LAB_WORKER_DATA_VOLUME_ID=$(json "$topology" worker_data_volume_id)"
    echo "LAB_GPU_MODEL_VOLUME_ID=$(json "$topology" gpu_model_volume_id)"
    echo "LAB_RELEASE_VERSION=$([ -z "$release" ] || json "$release" version)"
    echo "LAB_SECRETS_DIR=$SECRETS_DIR"
    echo "LAB_GATEWAY_SECRETS_DIR=/etc/lab/gateway-secrets"
    echo "LAB_PRICING_FILE=$RELEASE/config/pricing.json"
    echo "LAB_GATEWAY_LISTEN=127.0.0.1:8787,172.30.42.1:8787"
  } >/etc/lab/lab.env.new
  chmod 0644 /etc/lab/lab.env.new
  mv /etc/lab/lab.env.new /etc/lab/lab.env
}

install_units() {
  local unit
  for unit in "$1"/*.service "$1"/*.timer; do
    [ -f "$unit" ] && install -m 0644 "$unit" "/etc/systemd/system/$(basename "$unit")"
  done
  [ ! -f "$1/50-lab.rules" ] || install -m 0644 "$1/50-lab.rules" /etc/polkit-1/rules.d/50-lab.rules
  [ ! -f "$1/lab.tmpfiles.conf" ] || { install -m 0644 "$1/lab.tmpfiles.conf" /etc/tmpfiles.d/lab.conf; systemd-tmpfiles --create /etc/tmpfiles.d/lab.conf; }
  systemctl daemon-reload
}

mark_complete() {
  date -u +%Y-%m-%dT%H:%M:%SZ >"$STATE_DIR/bootstrap-complete"
  echo complete >"$STATE_DIR/bootstrap-stage"
}
