#!/usr/bin/env bash
set -Eeuo pipefail
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/common.sh"
MODE=${1:-startup}
NEW_RELEASE=${2:-0}
DATA=/srv/lab

install_secrets() {
  install_secret shared/ca-cert "$SECRETS_DIR/ca.crt" root:root 0444 required
  install_secret worker/control-client-cert "$SECRETS_DIR/control-client.crt" lab-control:lab-control 0400 required
  install_secret worker/control-client-key "$SECRETS_DIR/control-client.key" lab-control:lab-control 0400 required
  install_secret worker/operator-credential "$SECRETS_DIR/operator-credential" lab-control:lab-control 0400 required
  install_secret worker/hf-token "$SECRETS_DIR/hf-token" lab-control:lab-control 0400
  install_secret worker/gateway-client-cert /etc/lab/gateway-secrets/gateway-client.crt lab-gateway:lab-gateway 0400 required
  install_secret worker/gateway-client-key /etc/lab/gateway-secrets/gateway-client.key lab-gateway:lab-gateway 0400 required
  install -m 0444 "$SECRETS_DIR/ca.crt" /etc/lab/gateway-secrets/ca.crt
}

mount_data() {
  # shellcheck disable=SC1091
  . /etc/lab/lab.env
  "$RELEASE/scripts/host/attach-data.sh" "$LAB_WORKER_DATA_VOLUME_ID" "$DATA" lab-data
  install -d -o lab-control -g lab-control -m 0750 "$DATA/control"
  install -d -o root -g root -m 0750 "$DATA/backups"
  install -d -o lab-agent -g lab-agent -m 0750 "$DATA/workspaces" "$DATA/sessions" "$DATA/knowledge" "$DATA/cache"
}

start_services() {
  systemctl enable --now lab-control.service lab-gateway.service lab-backup.timer
  # shellcheck disable=SC1091
  . /etc/lab/lab.env
  if [ "${LAB_ENABLE_SEARCH:-0}" = 1 ]; then systemctl enable --now lab-search.service || log "search is not running (image digest not pinned yet?)"; fi
}

healthy() {
  curl --silent --output /dev/null --max-time 5 http://127.0.0.1:8080/api/v1/session \
    && curl --silent --fail --max-time 5 http://127.0.0.1:8787/health >/dev/null
}

case "$MODE" in
  firstboot)
    log "installing base packages"
    apt_install nftables jq sqlite3 curl ca-certificates git tmux ripgrep build-essential clang pkg-config libssl-dev \
      poppler-utils python3-venv python3-pip python3-yaml docker.io docker-compose-v2 unzip zstd

    log "creating service identities"
    ensure_group lab-operator
    ensure_user lab-control systemd-journal
    ensure_user lab-gateway
    ensure_user lab-agent
    ensure_user lab-operator lab-operator # the identity scripts/lab-remote.sh runs the lab CLI as: no sudo, no docker group

    log "swap (8 GiB safety net; steady-state use raises an alert)"
    if ! swapon --show | grep -q /swapfile; then
      [ -f /swapfile ] || { fallocate -l 8G /swapfile && chmod 0600 /swapfile && mkswap /swapfile >/dev/null; }
      swapon /swapfile
      grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >>/etc/fstab
    fi

    render_lab_env
    mount_data
    install_secrets
    install_units "$RELEASE/worker/services"
    # Before the firewall: the public proxy's user must exist for its rule.
    "$RELEASE/scripts/host/configure-access.sh"
    "$RELEASE/scripts/host/configure-firewall.sh" worker

    start_services
    retry 24 5 healthy || fail "worker services did not become healthy; see: journalctl -u lab-control -u lab-gateway"
    mark_complete
    log "worker ready"
    ;;

  startup)
    render_lab_env
    mount_data
    install_secrets
    install_units "$RELEASE/worker/services"
    # Not fatal here: a failed access change must not keep the control plane and gateway from starting.
    "$RELEASE/scripts/host/configure-access.sh" || log "ERROR: dashboard access was not configured; fix the cause and run 'make deploy'"
    "$RELEASE/scripts/host/configure-firewall.sh" worker
    if [ "$NEW_RELEASE" = 1 ]; then
      "$RELEASE/scripts/update-services.sh" worker
    else
      start_services
    fi
    ;;

  verify)
    # shellcheck disable=SC1091
    . /etc/lab/lab.env
    check() { if "${@:2}" >/dev/null 2>&1; then ok "$1"; else bad "$1"; fi; }
    refuse() { if "${@:2}" >/dev/null 2>&1; then bad "$1"; else ok "$1"; fi; }
    check "data volume $LAB_WORKER_DATA_VOLUME_ID is mounted at $DATA" test "$(cat $DATA/.lab-volume-id 2>/dev/null)" = "$LAB_WORKER_DATA_VOLUME_ID"
    for unit in lab-control lab-gateway; do check "$unit is active" systemctl is-active --quiet "$unit.service"; done
    check "backup timer is scheduled" systemctl is-active --quiet lab-backup.timer
    check "swap is configured" sh -c 'swapon --show | grep -q /swapfile'
    code=$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 5 http://127.0.0.1:8080/api/v1/status || true)
    check "dashboard API refuses a request with no operator identity (HTTP $code)" test "$code" = 401
    check "inference gateway answers on loopback" curl --silent --fail --max-time 5 http://127.0.0.1:8787/health
    refuse "agent identity cannot reach instance metadata" sudo -u lab-agent curl --silent --max-time 3 http://169.254.169.254/latest/meta-data/
    refuse "agent identity cannot reach the admin API" sudo -u lab-agent curl --silent --max-time 3 http://127.0.0.1:8080/api/v1/status
    refuse "agent identity cannot reach the GPU supervisor port" sudo -u lab-agent curl --silent --insecure --max-time 3 "https://$LAB_GPU_PRIVATE_IP:$LAB_GPU_API_PORT/health"
    refuse "agent identity cannot read the control database" sudo -u lab-agent test -r "$DATA/control/control.sqlite"
    refuse "agent identity cannot read client certificates" sudo -u lab-agent test -r "$SECRETS_DIR/control-client.key"
    check "agent identity can reach the inference gateway" sudo -u lab-agent curl --silent --fail --max-time 5 http://127.0.0.1:8787/health
    case "$LAB_ACCESS_MODE" in
      vpn)
        refuse "Tailscale Funnel (public exposure) is off" sh -c 'tailscale funnel status 2>/dev/null | grep -q "Funnel on"'
        check "Tailscale Serve publishes the dashboard to the tailnet" sh -c 'tailscale serve status 2>/dev/null | grep -q 127.0.0.1:8080'
        ;;
      public)
        check "the HTTPS proxy is active" systemctl is-active --quiet caddy.service
        # curl verifies the certificate; --resolve tests this host rather than whatever DNS currently says.
        code=$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 10 --resolve "$LAB_DASHBOARD_DOMAIN:443:127.0.0.1" \
          --header 'Tailscale-User-Login: forged@example.com' "https://$LAB_DASHBOARD_DOMAIN/api/v1/status" || true)
        check "https://$LAB_DASHBOARD_DOMAIN has a valid certificate and refuses a forged identity header (HTTP $code)" test "$code" = 401
        ;;
      private)
        refuse "nothing listens on the public web ports" sh -c "ss -Hltn '( sport = :80 or sport = :443 )' | grep -q ."
        ;;
    esac
    ;;

  restore)
    name=${2:?backup name}
    mode=${3:-inspect}
    # shellcheck disable=SC1091
    . /etc/lab/lab.env
    target="$DATA/backups/restore-${name%.tar.gz}"
    mkdir -p "$target"
    aws s3 cp --region "$LAB_AWS_REGION" --only-show-errors "s3://$LAB_BACKUP_BUCKET/backups/$LAB_ENVIRONMENT/$name" "$target.tar.gz"
    expected=$(aws s3 cp --region "$LAB_AWS_REGION" --only-show-errors "s3://$LAB_BACKUP_BUCKET/backups/$LAB_ENVIRONMENT/$name.sha256" - | tr -d '[:space:]')
    [ "$(sha256sum "$target.tar.gz" | cut -d' ' -f1)" = "$expected" ] || fail "backup checksum mismatch; not unpacking"
    tar --extract --gzip --file "$target.tar.gz" --directory "$target" --no-same-owner
    find "$target" -name '*.sqlite' | while IFS= read -r database; do
      [ "$(sqlite3 "$database" 'PRAGMA integrity_check;')" = ok ] || fail "integrity check failed for $database"
      echo "ok    $database"
    done
    if [ "$mode" != apply ]; then echo "Unpacked and verified at $target. Live data was not changed."; exit 0; fi
    systemctl stop lab-gateway.service lab-control.service
    cp "$DATA/control/control.sqlite" "$DATA/control/control.sqlite.before-restore"
    rm -f "$DATA/control/control.sqlite-wal" "$DATA/control/control.sqlite-shm"
    install -o lab-control -g lab-control -m 0640 "$target/control/control.sqlite" "$DATA/control/control.sqlite"
    if [ -d "$target/knowledge" ]; then cp -R --backup=numbered "$target/knowledge/." "$DATA/knowledge/" && chown -R lab-agent:lab-agent "$DATA/knowledge"; fi
    systemctl start lab-control.service lab-gateway.service
    echo "Restored. Previous control database kept as control.sqlite.before-restore."
    ;;

  search)
    # Run as the ExecStart of lab-search.service.
    image=$(python3 - "$RELEASE/config/versions.lock.yaml" <<'PY'
import sys, yaml
entry = yaml.safe_load(open(sys.argv[1]))["images"]["searxng"]
print(f"{entry['ref'].rsplit(':', 1)[0]}@{entry['digest']}" if entry.get("digest") else "")
PY
    )
    [ -n "$image" ] || fail "the SearXNG image digest is not pinned in config/versions.lock.yaml (scripts/resolve-versions.sh)"
    exec docker run --rm --name lab-search --read-only --cap-drop ALL --security-opt no-new-privileges --memory 512m --cpus 0.5 \
      --tmpfs /etc/searxng:rw,size=8m --publish 127.0.0.1:8888:8080 --publish 172.30.42.1:8888:8080 "$image"
    ;;

  *) fail "unknown mode '$MODE'" ;;
esac
