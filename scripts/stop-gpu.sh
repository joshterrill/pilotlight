#!/usr/bin/env bash
set -Eeuo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_tools aws jq terraform
load_lab_env
check_account
if [ "${1:-}" != --ec2 ]; then exec "$(dirname "${BASH_SOURCE[0]}")/lab-remote.sh" gpu stop; fi
gpu=$(tf_output gpu_instance_id)
[ -n "$gpu" ] || die "no deployed lab found in Terraform state"
confirm_cloud "stop GPU instance $gpu with EC2 StopInstances (in-flight work is interrupted; data volumes are kept)"
aws ec2 stop-instances --instance-ids "$gpu" --query 'StoppingInstances[0].CurrentState.Name' --output text
say "Stop requested. This is a normal stop, never a terminate: the model volume is untouched."
