#!/usr/bin/env bash
set -Eeuo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_tools aws jq terraform
load_lab_env
check_account
worker=$(tf_output worker_instance_id)
[ -n "$worker" ] || die "no deployed lab found in Terraform state"
for argument in "$@"; do
  case "$argument" in *[!A-Za-z0-9._/:=@,-]*) die "unsupported character in argument '$argument'" ;; esac
done
ssm_run "$worker" "sudo -u lab-operator /opt/lab/current/worker/bin/lab $*"
