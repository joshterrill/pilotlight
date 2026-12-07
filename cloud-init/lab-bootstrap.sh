#!/usr/bin/env bash
set -Eeuo pipefail

# shellcheck disable=SC1091
. /etc/lab/bootstrap.env
: "${LAB_AWS_REGION:?}" "${LAB_PARAMETER_PREFIX:?}" "${LAB_ROLE:?}"

MODE=${1:-startup}
STATE_DIR=/var/lib/lab
RELEASES=/opt/lab/releases
mkdir -p "$STATE_DIR" "$RELEASES"

stage() {
  echo "[lab-bootstrap] stage=$1 at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "$1" >"$STATE_DIR/bootstrap-stage"
}

# Covers apt/snap locks, IAM propagation and the gap before Terraform has written the parameters.
retry() {
  local attempts=$1 delay=$2 n=1
  shift 2
  until "$@"; do
    if [ "$n" -ge "$attempts" ]; then
      echo "[lab-bootstrap] giving up after $n attempts: $*" >&2
      return 1
    fi
    sleep "$delay"
    n=$((n + 1))
    delay=$((delay * 2 > 60 ? 60 : delay * 2))
  done
}

json_field() {
  python3 -c 'import json,sys; print(json.loads(sys.argv[1])[sys.argv[2]])' "$1" "$2"
}

if [ "$MODE" = firstboot ] && [ "$LAB_ROLE" = gpu ]; then
  # Until the release's idle guard is running, nothing else would stop a paid GPU whose provisioning hangs.
  # The GPU install step cancels this timer once the guard holds a bounded bootstrap lease.
  systemd-run --unit=lab-bootstrap-deadline --on-active=45min --timer-property=AccuracySec=30s \
    /usr/bin/systemctl poweroff || true
fi

stage aws-cli
if ! command -v aws >/dev/null 2>&1; then
  retry 10 5 snap wait system seed.loaded
  retry 8 10 snap install aws-cli --classic
fi

stage release-pointer
pointer=$(retry 30 5 aws ssm get-parameter --region "$LAB_AWS_REGION" \
  --name "$LAB_PARAMETER_PREFIX/shared/release" --query Parameter.Value --output text)
bucket=$(json_field "$pointer" bucket)
key=$(json_field "$pointer" key)
sha=$(json_field "$pointer" sha256)
case "$sha" in
  *[!0-9a-f]* | "") echo "[lab-bootstrap] release pointer has no valid sha256" >&2; exit 1 ;;
esac

target="$RELEASES/$sha"
if [ ! -f "$target/.complete" ]; then
  stage release-download
  archive="$RELEASES/$sha.tar.gz"
  retry 6 10 aws s3 cp --region "$LAB_AWS_REGION" --only-show-errors "s3://$bucket/$key" "$archive.partial"
  actual=$(sha256sum "$archive.partial" | cut -d' ' -f1)
  if [ "$actual" != "$sha" ]; then
    rm -f "$archive.partial"
    echo "[lab-bootstrap] release checksum mismatch: expected $sha, got $actual; refusing to install" >&2
    exit 1
  fi
  stage release-unpack
  rm -rf "$target.tmp"
  mkdir -p "$target.tmp"
  tar --extract --gzip --file "$archive.partial" --directory "$target.tmp" --no-same-owner --no-same-permissions
  touch "$target.tmp/.complete"
  rm -rf "$target"
  mv "$target.tmp" "$target"
  rm -f "$archive.partial"
fi

# ln + mv -T swaps the symlink atomically; the previous release directory stays in place for rollback.
if [ "$(readlink /opt/lab/current 2>/dev/null || true)" != "$target" ]; then
  previous=$(readlink /opt/lab/current 2>/dev/null || true)
  ln -sfn "$target" /opt/lab/current.new
  mv -T /opt/lab/current.new /opt/lab/current
  [ -z "$previous" ] || echo "$previous" >"$STATE_DIR/previous-release"
  NEW_RELEASE=1
fi

stage "host-$MODE"
exec /opt/lab/current/scripts/host/"$LAB_ROLE".sh "$MODE" "${NEW_RELEASE:-0}"
