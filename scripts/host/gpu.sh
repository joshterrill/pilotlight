#!/usr/bin/env bash
set -Eeuo pipefail
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/common.sh"
MODE=${1:-startup}
NEW_RELEASE=${2:-0}
MODELS=/srv/models
VENV=/opt/lab/venv
LEDGER_DIR=/var/lib/lab/ledger
export PYTHONPATH="$RELEASE/gpu"
ledger() { LAB_LEDGER_PATH="$LEDGER_DIR/ledger.sqlite" python3 -m supervisor.ledger_cli "$@"; }

identities() {
  ensure_group lab-ledger
  ensure_group lab-models
  ensure_user lab-supervisor lab-ledger,lab-models,systemd-journal
  ensure_user lab-downloader lab-models
  install -d -o lab-supervisor -g lab-ledger -m 2770 "$LEDGER_DIR"
}

start_guard() {
  install_units "$RELEASE/gpu/services"
  systemctl enable --now lab-idle-guard.service
  retry 6 2 systemctl is-active --quiet lab-idle-guard.service || fail "the idle guard did not start"
}

mount_models() {
  # shellcheck disable=SC1091
  . /etc/lab/lab.env
  "$RELEASE/scripts/host/attach-data.sh" "$LAB_GPU_MODEL_VOLUME_ID" "$MODELS" lab-models
  install -d -o lab-downloader -g lab-models -m 2750 "$MODELS/hf-cache" "$MODELS/manifests" "$MODELS/tmp"
  install -d -o lab-supervisor -g lab-models -m 2770 "$MODELS/jobs"
  install -d -o root -g root -m 0755 "$MODELS/runtime-cache"
}

install_secrets() {
  install_secret shared/ca-cert /etc/lab/tls/ca.crt root:root 0444 required
  install_secret gpu/server-cert /etc/lab/tls/server.crt lab-supervisor:lab-supervisor 0400 required
  install_secret gpu/server-key /etc/lab/tls/server.key lab-supervisor:lab-supervisor 0400 required
  # root-only on purpose: systemd hands it to the downloader unit as a credential.
  install_secret gpu/hf-token "$SECRETS_DIR/hf-token" root:root 0400
}

python_env() {
  [ -x "$VENV/bin/python" ] || python3 -m venv "$VENV"
  "$VENV/bin/pip" install --quiet --disable-pip-version-check --require-hashes --requirement "$RELEASE/gpu/requirements.txt"
}

engine_network() {
  docker network inspect lab-engine >/dev/null 2>&1 \
    || docker network create --driver bridge --subnet 172.30.0.0/24 --opt com.docker.network.bridge.name=lab-engine0 lab-engine >/dev/null
}

case "$MODE" in
  firstboot)
    render_lab_env
    identities
    # Order matters: the guard and a bounded 30-minute lease exist before anything slow, so a hung install cannot
    # leave a paid GPU running. Only then is the cloud-init deadline timer cancelled.
    start_guard
    ledger acquire --kind bootstrap --request-id firstboot --ttl 1800 >/dev/null
    systemctl stop lab-bootstrap-deadline.timer 2>/dev/null || true

    log "installing base packages"
    apt_install nftables jq sqlite3 python3-venv python3-pip
    mount_models
    install_secrets
    python_env
    nvidia-smi >/dev/null || fail "nvidia-smi failed: the AMI's NVIDIA driver is not working on this instance type"
    docker info 2>/dev/null | grep -qi 'runtimes.*nvidia' || fail "Docker has no NVIDIA runtime; this AMI is not the expected Deep Learning Base GPU image"
    engine_network
    "$RELEASE/scripts/host/configure-firewall.sh" gpu

    systemctl enable --now lab-gpu-supervisor.service
    retry 12 5 systemctl is-active --quiet lab-gpu-supervisor.service || fail "the supervisor did not start; see: journalctl -u lab-gpu-supervisor"
    mark_complete
    ledger release --request-id firstboot
    log "GPU host ready. It now stops itself after the idle timeout unless work arrives."
    ;;

  startup)
    render_lab_env
    identities
    start_guard # first, on every boot
    mount_models
    install_secrets
    if [ "$NEW_RELEASE" = 1 ]; then python_env; fi
    engine_network
    "$RELEASE/scripts/host/configure-firewall.sh" gpu
    if [ "$NEW_RELEASE" = 1 ]; then "$RELEASE/scripts/update-services.sh" gpu; else systemctl enable --now lab-gpu-supervisor.service; fi
    ;;

  verify)
    # shellcheck disable=SC1091
    . /etc/lab/lab.env
    check() { if "${@:2}" >/dev/null 2>&1; then ok "$1"; else bad "$1"; fi; }
    refuse() { if "${@:2}" >/dev/null 2>&1; then bad "$1"; else ok "$1"; fi; }
    check "idle guard is active" systemctl is-active --quiet lab-idle-guard.service
    check "supervisor is active" systemctl is-active --quiet lab-gpu-supervisor.service
    check "model volume $LAB_GPU_MODEL_VOLUME_ID is mounted at $MODELS" test "$(cat $MODELS/.lab-volume-id 2>/dev/null)" = "$LAB_GPU_MODEL_VOLUME_ID"
    check "NVIDIA driver responds" nvidia-smi
    check "provisioning completed" test -f "$STATE_DIR/bootstrap-complete"
    refuse "supervisor identity cannot reach instance metadata" sudo -u lab-supervisor curl --silent --max-time 3 http://169.254.169.254/latest/meta-data/
    refuse "supervisor identity cannot use Docker" sudo -u lab-supervisor docker ps
    refuse "engine API is not reachable on the private address" curl --silent --max-time 3 "http://$LAB_GPU_PRIVATE_IP:8000/health"
    refuse "the supervisor API refuses a client with no certificate" curl --silent --insecure --max-time 3 "https://127.0.0.1:$LAB_GPU_API_PORT/health"
    echo "ledger: $(ledger status | tr -d '\n ' | cut -c1-300)"
    ;;

  *) fail "unknown mode '$MODE'" ;;
esac
