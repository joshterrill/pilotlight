#!/usr/bin/env bash
# Decommission the lab. Deliberately several explicit steps; nothing here runs by accident.
#
#   destroy-lab.sh --help
#   destroy-lab.sh --plan              what Terraform would remove (same as `make destroy-plan`)
#   destroy-lab.sh --apply             snapshot both data volumes, then destroy compute and network.
#                                      The data volumes and all buckets are KEPT (removed from state only).
#   destroy-lab.sh --apply --delete-data   as above, then also delete the two data volumes (snapshots remain)
#   destroy-lab.sh --everything        remove ALL of it, keeping nothing: instances, network, roles, volumes,
#                                      secrets, and the three S3 buckets. Works on a half-finished apply.
set -Eeuo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
case "${1:-}" in
  --plan) exec "$(dirname "${BASH_SOURCE[0]}")/tf.sh" destroy-plan ;;
  --apply | --everything) ;;
  *) sed -n '2,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
esac
require_tools aws jq terraform
load_lab_env
check_account

# Only things recorded in this clone's Terraform state, under its parameter prefix, or in its three buckets are
# touched, so nothing that existed in the account before the lab can be removed.
if [ "$1" = --everything ]; then
  confirm_cloud "DELETE EVERYTHING this lab created in this account: instances, network, roles, data volumes, secrets under $LAB_PREFIX, and its S3 buckets with all their contents. No snapshots are taken"
  printf 'This cannot be undone. Type "destroy %s" to proceed: ' "$LAB_PROJECT"
  IFS= read -r reply || reply=""
  [ "$reply" = "destroy $LAB_PROJECT" ] || die "not confirmed; nothing was changed"

  if [ -f "$ENV_DIR/backend.hcl" ] && terraform -chdir="$ENV_DIR" init -input=false -backend-config=backend.hcl >/dev/null 2>&1; then
    resources=$(terraform -chdir="$ENV_DIR" show -json | jq -c '[.. | objects | select(.mode? == "managed" and .type? != null)]')
    ids() { printf '%s' "$resources" | jq -r --arg type "$1" '.[] | select(.type == $type) | .values.id // empty'; }
    volumes=$(ids aws_ebs_volume)
    for instance in $(ids aws_instance); do
      aws ec2 modify-instance-attribute --instance-id "$instance" --no-disable-api-termination || true
    done
    # prevent_destroy cannot be overridden, so the volumes leave the state and are deleted directly below.
    for address in module.storage.aws_volume_attachment.worker_data module.storage.aws_volume_attachment.gpu_models \
      module.storage.aws_ebs_volume.worker_data module.storage.aws_ebs_volume.gpu_models; do
      terraform -chdir="$ENV_DIR" state rm "$address" >/dev/null 2>&1 || true
    done
    release_vars=()
    [ -f "$ENV_DIR/release.auto.tfvars.json" ] || release_vars=(-var "release_key=releases/$(printf '%064d' 0)/lab-release.tar.gz" -var "release_sha256=$(printf '%064d' 0)")
    terraform -chdir="$ENV_DIR" destroy ${release_vars[@]+"${release_vars[@]}"}
    for volume in $volumes; do
      aws ec2 wait volume-available --volume-ids "$volume" 2>/dev/null || true
      aws ec2 delete-volume --volume-id "$volume" && say "  deleted volume $volume"
    done
  else
    say "No initialised Terraform backend here: skipping instances and network."
  fi

  say "Deleting parameters under $LAB_PREFIX ..."
  aws ssm get-parameters-by-path --path "$LAB_PREFIX" --recursive --query 'Parameters[].Name' --output text | tr '\t' '\n' | sed '/^$/d' | while IFS= read -r name; do
    aws ssm delete-parameter --name "$name" && say "  deleted $name"
  done

  if [ -f "$BOOT_DIR/terraform.tfstate" ]; then
    boot=$(terraform -chdir="$BOOT_DIR" output -json 2>/dev/null || echo '{}')
    for bucket in $(printf '%s' "$boot" | jq -r '[.release_bucket.value, .backup_bucket.value, .state_bucket.value][] | select(. != null)'); do
      say "Emptying and deleting s3://$bucket ..."
      while :; do
        batch=$(aws s3api list-object-versions --bucket "$bucket" --max-items 500 --output json 2>/dev/null \
          | jq -c '{Objects: ([.Versions[]?, .DeleteMarkers[]?] | map({Key, VersionId})), Quiet: true}' || echo '{"Objects":[]}')
        [ "$(printf '%s' "$batch" | jq '.Objects | length')" -gt 0 ] || break
        aws s3api delete-objects --bucket "$bucket" --delete "$batch" >/dev/null
      done
      aws s3api delete-bucket --bucket "$bucket" && say "  deleted $bucket"
    done
    if terraform -chdir="$BOOT_DIR" state list 2>/dev/null | grep -q '^aws_iam_role.deployer'; then
      terraform -chdir="$BOOT_DIR" destroy -input=false -auto-approve -target='aws_iam_role_policy.deployer[0]' -target='aws_iam_role.deployer[0]'
    fi
  fi
  say ""
  say "Done. To start again in the right account, remove this clone's local record of the old one:"
  say "  rm -rf .lab infra/bootstrap/terraform.tfstate* infra/environments/lab/{backend.hcl,terraform.tfvars,release.auto.tfvars.json,.terraform}"
  say "then run ./init.sh and choose the other profile."
  exit 0
fi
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
