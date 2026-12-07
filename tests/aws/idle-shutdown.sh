#!/usr/bin/env bash
# Never stops the GPU itself: the test passes only if the GPU powers itself off.
set -Eeuo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/../../scripts/lib.sh"
require_tools aws jq terraform
load_lab_env
check_account
[ "${LAB_AWS_TESTS_APPROVED:-}" = yes ] || die "set LAB_AWS_TESTS_APPROVED=yes to run paid cloud tests"
gpu=$(tf_output gpu_instance_id)
worker=$(tf_output worker_instance_id)
state() { aws ec2 describe-instances --instance-ids "$1" --query 'Reservations[0].Instances[0].State.Name' --output text; }
stamp() { date -u +%Y-%m-%dT%H:%M:%SZ; }
trap 'echo "$(stamp) final: gpu=$(state "$gpu") worker=$(state "$worker")"' EXIT

confirm_cloud "start GPU $gpu and leave it idle until it stops itself (about 25 minutes of GPU compute)"
"$ROOT/scripts/lab-remote.sh" gpu start --wait
echo "$(stamp) GPU ready; last qualifying work has ended. Expect self-stop at about +900 s."
ready=$(date +%s)

if [ "${1:-}" = --worker-off ]; then
  echo "$(stamp) stopping the worker so the GPU has no control plane (L11)"
  aws ec2 stop-instances --instance-ids "$worker" >/dev/null
fi

while :; do
  now=$(($(date +%s) - ready))
  current=$(state "$gpu")
  echo "$(stamp) +${now}s gpu=$current"
  if [ "$current" != running ]; then break; fi
  [ "${1:-}" = --worker-off ] || "$ROOT/scripts/lab-remote.sh" status >/dev/null 2>&1 || true # dashboard-style polling must not extend the timer
  [ "$now" -lt 1500 ] || die "GPU still running 1500 s after becoming idle: the idle guard did not stop it. STOP IT NOW: scripts/stop-gpu.sh --ec2"
  sleep 5
done
left_running=$(($(date +%s) - ready))
[ "$left_running" -ge 890 ] || die "GPU left 'running' after only ${left_running}s: stopped early"
aws ec2 wait instance-stopped --instance-ids "$gpu"
echo "$(stamp) gpu=stopped (left running at +${left_running}s; never 'terminated')"
for volume in $(tf_output gpu_model_volume_id); do
  echo "$(stamp) model volume $volume: $(aws ec2 describe-volumes --volume-ids "$volume" --query 'Volumes[0].State' --output text)"
done
if [ "${1:-}" = --worker-off ]; then "$ROOT/start-worker.sh"; fi
echo "PASS: record this output in docs/implementation-status.md"
