#!/usr/bin/env bash
set -Eeuo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/../../scripts/lib.sh"
require_tools aws jq terraform
load_lab_env
check_account
[ "${LAB_AWS_TESTS_APPROVED:-}" = yes ] || die "set LAB_AWS_TESTS_APPROVED=yes to run cloud tests"
worker=$(tf_output worker_instance_id)
gpu=$(tf_output gpu_instance_id)
volume=$(tf_output worker_data_volume_id)
state() { aws ec2 describe-instances --instance-ids "$1" --query 'Reservations[0].Instances[0].State.Name' --output text; }

gpu_before=$(state "$gpu")
echo "Waiting for the worker to reach 'stopped' (use the dashboard's Shut down worker button now)..."
aws ec2 wait instance-stopped --instance-ids "$worker"
[ "$(state "$worker")" = stopped ] || die "worker is $(state "$worker"), expected stopped"
echo "ok    worker stopped (not terminated)"
"$ROOT/start-worker.sh"
attached=$(aws ec2 describe-volumes --volume-ids "$volume" --query 'Volumes[0].Attachments[0].InstanceId' --output text)
if [ "$attached" = "$worker" ]; then echo "ok    same instance, same data volume"; else die "data volume is attached to $attached"; fi
if [ "$(state "$gpu")" = "$gpu_before" ]; then echo "ok    GPU state unchanged ($gpu_before): starting the worker did not start it"; else die "GPU went from $gpu_before to $(state "$gpu")"; fi
"$ROOT/scripts/verify-deployment.sh"
echo "PASS: record this output in docs/implementation-status.md"
