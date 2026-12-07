#!/usr/bin/env bash
# Decommission the lab. Deliberately several explicit steps; nothing here runs by accident.
#
#   destroy-lab.sh --help
#   destroy-lab.sh --plan              what Terraform would remove (same as `make destroy-plan`)
#   destroy-lab.sh --apply             snapshot both data volumes, then destroy compute and network.
#                                      The data volumes and all buckets are KEPT (removed from state only).
#   destroy-lab.sh --apply --delete-data   as above, then also delete the two data volumes (snapshots remain)
#
# Buckets (state, releases, backups) and the snapshots are never deleted by this script.
set -Eeuo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
case "${1:-}" in
  --plan) exec "$(dirname "${BASH_SOURCE[0]}")/tf.sh" destroy-plan ;;
  --apply) ;;
  *) sed -n '2,11p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
esac
require_tools aws jq terraform
load_lab_env
check_account
worker=$(tf_output worker_instance_id)
gpu=$(tf_output gpu_instance_id)
worker_volume=$(tf_output worker_data_volume_id)
gpu_volume=$(tf_output gpu_model_volume_id)
[ -n "$worker" ] || die "no deployed lab found in Terraform state"

confirm_cloud "DESTROY the lab's instances, network and IAM roles (data volumes are snapshotted and kept)"
printf 'This cannot be undone. Type "destroy %s" to proceed: ' "$LAB_PROJECT"
IFS= read -r reply || reply=""
[ "$reply" = "destroy $LAB_PROJECT" ] || die "not confirmed; nothing was changed"

say "Snapshotting data volumes (required before anything is removed)..."
for volume in "$worker_volume" "$gpu_volume"; do
  snapshot=$(aws ec2 create-snapshot --volume-id "$volume" --description "$LAB_PROJECT/$LAB_ENVIRONMENT final snapshot before destroy" \
    --tag-specifications "ResourceType=snapshot,Tags=[{Key=Project,Value=$LAB_PROJECT},{Key=Environment,Value=$LAB_ENVIRONMENT},{Key=Purpose,Value=final-snapshot}]" \
    --query SnapshotId --output text)
  say "  $volume -> $snapshot"
  aws ec2 wait snapshot-completed --snapshot-ids "$snapshot"
done

say "Releasing the data volumes from Terraform state so they survive the destroy..."
terraform -chdir="$ENV_DIR" state rm module.storage.aws_volume_attachment.worker_data module.storage.aws_volume_attachment.gpu_models \
  module.storage.aws_ebs_volume.worker_data module.storage.aws_ebs_volume.gpu_models
for instance in "$worker" "$gpu"; do
  aws ec2 modify-instance-attribute --instance-id "$instance" --no-disable-api-termination
done
terraform -chdir="$ENV_DIR" destroy

if [ "${2:-}" = --delete-data ]; then
  printf 'Also delete the data volumes %s and %s (their snapshots are kept)? Type "delete data": ' "$worker_volume" "$gpu_volume"
  IFS= read -r reply || reply=""
  if [ "$reply" = "delete data" ]; then
    for volume in "$worker_volume" "$gpu_volume"; do aws ec2 delete-volume --volume-id "$volume" && say "  deleted $volume"; done
  else
    say "Data volumes kept."
  fi
else
  say "Data volumes kept: $worker_volume, $gpu_volume (still billed as EBS storage until you delete them)."
fi
say "Buckets and snapshots were not touched. See docs/operations.md for removing them."
