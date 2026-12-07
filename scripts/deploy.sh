#!/usr/bin/env bash
set -Eeuo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_tools aws jq terraform
load_lab_env
check_account
worker=$(tf_output worker_instance_id)
gpu=$(tf_output gpu_instance_id)
[ -n "$worker" ] || die "no deployed lab found in Terraform state"

confirm_cloud "install the pinned release on the worker ($worker) and restart its lab services"
ssm_run "$worker" "sudo /usr/local/sbin/lab-bootstrap startup" || die "worker update failed (it rolls back on its own; see the output above)"
say "Worker updated."

if [ "${1:-}" = --gpu ]; then
  state=$(aws ec2 describe-instances --instance-ids "$gpu" --query 'Reservations[0].Instances[0].State.Name' --output text)
  if [ "$state" = running ]; then
    ssm_run "$gpu" "sudo /usr/local/sbin/lab-bootstrap startup" || die "GPU update failed"
    say "GPU updated."
  else
    say "GPU is $state: left alone. It installs the release when it next boots."
  fi
else
  say "GPU not touched. It installs the release when it next boots (or run: deploy.sh --gpu while it is running)."
fi
