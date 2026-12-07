#!/usr/bin/env bash
set -Eeuo pipefail

if [ "${1:-}" != --on-host ]; then
  . "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
  require_tools aws jq terraform
  load_lab_env
  check_account
  worker=$(tf_output worker_instance_id)
  [ -n "$worker" ] || die "no deployed lab found in Terraform state"
  ssm_run "$worker" "sudo /opt/lab/current/scripts/backup.sh --on-host"
  exit 0
fi

# shellcheck disable=SC1091
. /etc/lab/lab.env
: "${LAB_BACKUP_BUCKET:?}" "${LAB_ENVIRONMENT:?}" "${LAB_AWS_REGION:?}"
DATA=/srv/lab
stamp=$(date -u +%Y%m%dT%H%M%SZ)
work=$(mktemp -d "$DATA/backups/backup-$stamp.XXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/control" "$work/knowledge" "$work/workspaces"

# .backup is SQLite's online backup API: consistent while the database is in use, unlike copying the file or its WAL.
sqlite3 "$DATA/control/control.sqlite" ".backup '$work/control/control.sqlite'"
find "$DATA/knowledge" -name research.sqlite 2>/dev/null | while IFS= read -r database; do
  target="$work/knowledge/${database#"$DATA/knowledge/"}"
  mkdir -p "$(dirname "$target")"
  sqlite3 "$database" ".backup '$target'"
done
for workspace in "$DATA"/workspaces/*/; do
  [ -d "$workspace" ] || continue
  name=$(basename "$workspace")
  for part in findings checkpoints experiments; do
    [ -d "$workspace$part" ] && mkdir -p "$work/workspaces/$name" && cp -R "$workspace$part" "$work/workspaces/$name/"
  done
done

archive="$DATA/backups/lab-backup-$stamp.tar.gz"
tar --create --gzip --file "$archive" --directory "$work" .
sha256sum "$archive" | cut -d' ' -f1 >"$archive.sha256"
aws s3 cp --region "$LAB_AWS_REGION" --only-show-errors "$archive" "s3://$LAB_BACKUP_BUCKET/backups/$LAB_ENVIRONMENT/lab-backup-$stamp.tar.gz"
aws s3 cp --region "$LAB_AWS_REGION" --only-show-errors "$archive.sha256" "s3://$LAB_BACKUP_BUCKET/backups/$LAB_ENVIRONMENT/lab-backup-$stamp.tar.gz.sha256"
# Three archives stay: six files, each archive plus its .sha256.
find "$DATA/backups" -maxdepth 1 -name 'lab-backup-*.tar.gz*' | sort | head -n -6 | xargs -r rm -f
echo "backup lab-backup-$stamp.tar.gz uploaded ($(du -h "$archive" | cut -f1))"
