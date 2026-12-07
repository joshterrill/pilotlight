#!/usr/bin/env bash
set -Eeuo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_tools aws jq terraform
load_lab_env
check_account
bucket=$(cfg backup_bucket)
[ -n "$bucket" ] || die "no backup bucket configured"
prefix="backups/$LAB_ENVIRONMENT"

if [ "${1:-}" = --list ] || [ $# -eq 0 ]; then
  aws s3 ls "s3://$bucket/$prefix/" | grep 'tar.gz$' || say "no backups yet"
  exit 0
fi
name=$1
case "$name" in lab-backup-[0-9]*T[0-9]*Z.tar.gz) ;; *) die "backup name must look like lab-backup-20261206T200000Z.tar.gz (see --list)" ;; esac
worker=$(tf_output worker_instance_id)
[ -n "$worker" ] || die "no deployed lab found in Terraform state"
mode=inspect
if [ "${2:-}" = --apply ]; then
  confirm_cloud "REPLACE the worker's live control and research databases with $name (services restart; current databases are kept beside them as *.before-restore)"
  mode=apply
fi
ssm_run "$worker" "sudo /opt/lab/current/scripts/host/worker.sh restore $name $mode"
