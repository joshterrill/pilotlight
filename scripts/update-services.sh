#!/usr/bin/env bash
set -Eeuo pipefail
ROLE=${1:?usage: update-services.sh worker|gpu [--rollback]}
STATE_DIR=/var/lib/lab
log() { echo "[update-services] $*"; }

case "$ROLE" in
  worker) units="lab-control.service lab-gateway.service"; probe() { curl --silent --output /dev/null --max-time 5 http://127.0.0.1:8080/api/v1/session && curl --silent --fail --max-time 5 http://127.0.0.1:8787/health >/dev/null; } ;;
  # The engine is not restarted here: the supervisor owns it, and a rollout must not interrupt or wake inference.
  gpu) units="lab-idle-guard.service lab-gpu-supervisor.service"; probe() { systemctl is-active --quiet lab-idle-guard.service && systemctl is-active --quiet lab-gpu-supervisor.service; } ;;
  *) echo "unknown role $ROLE" >&2; exit 64 ;;
esac

rollback() {
  local previous
  previous=$(cat "$STATE_DIR/previous-release" 2>/dev/null || true)
  [ -n "$previous" ] && [ -d "$previous" ] || { log "no previous release to roll back to"; return 1; }
  log "rolling back to $previous"
  ln -sfn "$previous" /opt/lab/current.new && mv -T /opt/lab/current.new /opt/lab/current
  if [ "$ROLE" = worker ] && [ -f /srv/lab/backups/pre-update-control.sqlite ]; then
    systemctl stop lab-control.service
    cp /srv/lab/backups/pre-update-control.sqlite /srv/lab/control/control.sqlite
    rm -f /srv/lab/control/control.sqlite-wal /srv/lab/control/control.sqlite-shm
    chown lab-control:lab-control /srv/lab/control/control.sqlite
  fi
  # shellcheck disable=SC2086
  systemctl restart $units
}

if [ "${2:-}" = --rollback ]; then rollback; exit $?; fi

# Migrations are forward-only, so a rollback restores this copy rather than downgrading the schema.
if [ "$ROLE" = worker ] && [ -f /srv/lab/control/control.sqlite ]; then
  mkdir -p /srv/lab/backups
  sqlite3 /srv/lab/control/control.sqlite ".backup '/srv/lab/backups/pre-update-control.sqlite'"
fi
systemctl daemon-reload
# shellcheck disable=SC2086
systemctl restart $units
for attempt in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if probe; then log "services healthy on $(readlink /opt/lab/current) (attempt $attempt)"; exit 0; fi
  sleep 5
done
log "services did not become healthy on the new release"
rollback || true
exit 1
