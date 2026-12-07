#!/usr/bin/env bash
set -Eeuo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_tools aws jq terraform
load_lab_env
check_account
FAILURES=0
worker=$(tf_output worker_instance_id)
gpu=$(tf_output gpu_instance_id)
[ -n "$worker" ] && [ -n "$gpu" ] || die "no deployed lab found in Terraform state"

say "AWS:"
for pair in "worker:$worker" "gpu:$gpu"; do
  role=${pair%%:*}; id=${pair#*:}
  described=$(aws ec2 describe-instances --instance-ids "$id" --query 'Reservations[0].Instances[0].[State.Name,InstanceInitiatedShutdownBehavior,MetadataOptions.HttpTokens,IamInstanceProfile.Arn]' --output text 2>/dev/null || true)
  state=$(printf '%s' "$described" | cut -f1)
  behaviour=$(aws ec2 describe-instance-attribute --instance-id "$id" --attribute instanceInitiatedShutdownBehavior --query InstanceInitiatedShutdownBehavior.Value --output text)
  if [ "$behaviour" = stop ]; then ok "$role $id: shutdown behaviour is stop ($state)"; else bad "$role $id: shutdown behaviour is '$behaviour', must be stop"; fi
  case "$described" in *required*) ok "$role: IMDSv2 required" ;; *) bad "$role: IMDSv2 is not required" ;; esac
  case "$described" in *"instance-profile/$LAB_PROJECT-$LAB_ENVIRONMENT-$role"*) ok "$role: instance profile is the $role role" ;; *) bad "$role: unexpected instance profile" ;; esac
done
access=$(tf_output access_mode)
open_ports() {
  # shellcheck disable=SC2016  # backticks are JMESPath literals, not shell
  aws ec2 describe-security-groups --filters "Name=tag:Project,Values=$LAB_PROJECT" "Name=tag:Environment,Values=$LAB_ENVIRONMENT" "Name=tag:Role,Values=$1" \
    --query 'SecurityGroups[].IpPermissions[?IpRanges[?CidrIp==`0.0.0.0/0`]][].FromPort' --output text | tr '\t' '\n' | sort -n | tr '\n' ' ' | sed 's/ *$//'
}
open=$(open_ports gpu)
if [ -z "$open" ]; then ok "the GPU accepts nothing from the internet"; else bad "the GPU security group allows inbound from 0.0.0.0/0 on: $open"; fi
open=$(open_ports worker)
if [ "$access" = public ]; then
  if [ "$open" = "80 443" ]; then ok "the worker accepts only ports 80 and 443 from the internet (public access)"; else bad "public access should open exactly ports 80 and 443 on the worker; found: ${open:-none}"; fi
elif [ -z "$open" ]; then ok "the worker accepts nothing from the internet ($access access)"
else bad "the worker security group allows inbound from 0.0.0.0/0 on: $open"; fi
for pair in "worker_data_volume_id:$worker" "gpu_model_volume_id:$gpu"; do
  volume=$(tf_output "${pair%%:*}")
  attached=$(aws ec2 describe-volumes --volume-ids "$volume" --query 'Volumes[0].Attachments[0].InstanceId' --output text)
  if [ "$attached" = "${pair#*:}" ]; then ok "volume $volume is attached to ${pair#*:}"; else bad "volume $volume is attached to '$attached', expected ${pair#*:}"; fi
done

if [ "$access" = public ] && command -v curl >/dev/null 2>&1; then
  say "Public dashboard:"
  url=$(tf_output dashboard_url)
  address=$(tf_output dashboard_public_ip)
  answer=$(curl --silent --output /dev/null --max-time 15 --write-out '%{http_code} %{remote_ip}' "$url/api/v1/status" || true)
  if [ "$answer" = "401 $address" ]; then ok "$url resolves to $address, presents a valid certificate and requires sign-in"
  else bad "$url answered '${answer:-nothing}', expected '401 $address': check the DNS A record and that the certificate was issued (journalctl -u caddy on the worker)"; fi
fi

say "Worker (over SSM):"
if report=$(ssm_run "$worker" "sudo /opt/lab/current/scripts/host/worker.sh verify" 2>&1); then
  printf '%s\n' "$report" | sed 's/^/  /'
  FAILURES=$((FAILURES + $(printf '%s\n' "$report" | grep -c '^FAIL' || true)))
else
  bad "could not run the worker self-check over SSM: $report"
fi

gpu_state=$(aws ec2 describe-instances --instance-ids "$gpu" --query 'Reservations[0].Instances[0].State.Name' --output text)
say "GPU ($gpu_state):"
if [ "$gpu_state" != running ] && [ "${1:-}" = --wake ]; then
  confirm_cloud "start the GPU for verification (paid compute until it stops itself after 15 idle minutes)"
  "$(dirname "${BASH_SOURCE[0]}")/lab-remote.sh" gpu start --wait || bad "the lab could not start the GPU"
  gpu_state=$(aws ec2 describe-instances --instance-ids "$gpu" --query 'Reservations[0].Instances[0].State.Name' --output text)
fi
if [ "$gpu_state" = running ]; then
  if report=$(ssm_run "$gpu" "sudo /opt/lab/current/scripts/host/gpu.sh verify" 2>&1); then
    printf '%s\n' "$report" | sed 's/^/  /'
    FAILURES=$((FAILURES + $(printf '%s\n' "$report" | grep -c '^FAIL' || true)))
  else
    bad "could not run the GPU self-check over SSM: $report"
  fi
  say "  The GPU was not stopped by this script; its own idle guard stops it after 15 idle minutes."
else
  skip "GPU checks need it running; it was not started (use --wake to verify it, which costs compute time)"
fi

[ "$FAILURES" -eq 0 ] || die "$FAILURES check(s) failed"
say "Verification passed."
