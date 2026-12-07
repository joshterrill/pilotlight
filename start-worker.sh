#!/usr/bin/env bash
set -Eeuo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ENV_DIR="$ROOT/infra/environments/lab"
CONFIG="$ROOT/.lab/config.env"

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }

command -v terraform >/dev/null 2>&1 || die "terraform is not installed (needed to read the lab's state outputs)"
command -v aws >/dev/null 2>&1 || die "the AWS CLI v2 is not installed"
aws --version 2>&1 | grep -q '^aws-cli/2' || die "AWS CLI v2 is required"
command -v jq >/dev/null 2>&1 || die "jq is not installed"

if [ -z "${AWS_PROFILE:-}" ] && [ -f "$CONFIG" ]; then
  saved=$(sed -n 's/^aws_profile=//p' "$CONFIG" | tail -1)
  [ -z "$saved" ] || export AWS_PROFILE="$saved"
fi

if ! outputs=$(terraform -chdir="$ENV_DIR" output -json 2>&1); then
  die "cannot read the lab's Terraform outputs: $outputs
The lab must already be deployed and initialised here (./init.sh, then make apply). Nothing was started."
fi
output() { printf '%s' "$outputs" | jq -r --arg name "$1" '.[$name].value // empty'; }
WORKER_INSTANCE_ID=$(output worker_instance_id)
AWS_REGION=$(output aws_region)
EXPECTED_ACCOUNT=$(output aws_account_id)
PROJECT=$(output project)
ENVIRONMENT=$(output environment)
DASHBOARD_URL=$(output dashboard_url)
PORT_FORWARD=$(output dashboard_port_forward)
if [ -z "$WORKER_INSTANCE_ID" ] || [ -z "$AWS_REGION" ] || [ -z "$EXPECTED_ACCOUNT" ]; then
  die "the Terraform state has no worker_instance_id / aws_region / aws_account_id outputs. Is the lab deployed? Nothing was started."
fi
export AWS_REGION AWS_DEFAULT_REGION="$AWS_REGION"

if ! account=$(aws sts get-caller-identity --query Account --output text 2>&1); then
  die "AWS credentials are missing or expired: $account
If this is an SSO profile, run: aws sso login${AWS_PROFILE:+ --profile $AWS_PROFILE}"
fi
[ "$account" = "$EXPECTED_ACCOUNT" ] || die "these credentials are for account $account, but the lab is in account $EXPECTED_ACCOUNT. Nothing was started."

describe() {
  aws ec2 describe-instances --region "$AWS_REGION" --instance-ids "$WORKER_INSTANCE_ID" --output json
}
if ! description=$(describe 2>&1); then
  die "cannot find worker instance $WORKER_INSTANCE_ID in $AWS_REGION: $description"
fi
field() { printf '%s' "$description" | jq -r "$1 // empty"; }
tag() { printf '%s' "$description" | jq -r --arg key "$1" '.Reservations[0].Instances[0].Tags[]? | select(.Key == $key) | .Value'; }

[ "$(field '.Reservations[0].Instances[0].InstanceId')" = "$WORKER_INSTANCE_ID" ] || die "AWS returned a different instance than $WORKER_INSTANCE_ID. Nothing was started."
if [ "$(tag Project)" != "$PROJECT" ] || [ "$(tag Environment)" != "$ENVIRONMENT" ] || [ "$(tag Role)" != worker ]; then
  die "instance $WORKER_INSTANCE_ID is not tagged as this lab's worker (Project=$(tag Project) Environment=$(tag Environment) Role=$(tag Role)). Nothing was started."
fi

state=$(field '.Reservations[0].Instances[0].State.Name')
say "Lab worker $WORKER_INSTANCE_ID ($PROJECT/$ENVIRONMENT, $AWS_REGION, account $account) is $state."

if [ "$state" = stopping ]; then
  say "Waiting for it to finish stopping (up to 10 minutes)..."
  aws ec2 wait instance-stopped --region "$AWS_REGION" --instance-ids "$WORKER_INSTANCE_ID" \
    || die "the worker did not reach 'stopped' in time. Check it in the EC2 console and run this again."
  state=stopped
fi

case "$state" in
  stopped)
    say "Starting it. Compute charges for the worker resume from now. (The GPU is not started.)"
    if ! started=$(aws ec2 start-instances --region "$AWS_REGION" --instance-ids "$WORKER_INSTANCE_ID" 2>&1); then
      case "$started" in
        *InsufficientInstanceCapacity*) die "AWS has no capacity for the worker's instance type in its zone right now. Nothing was changed; try again later.
$started" ;;
        *UnauthorizedOperation* | *AccessDenied*) die "your identity is not allowed to start this instance (needs ec2:StartInstances on $WORKER_INSTANCE_ID).
$started" ;;
        *) die "AWS refused to start the worker: $started" ;;
      esac
    fi
    ;;
  pending) say "It is already starting." ;;
  running) say "It is already running; no start request was sent." ;;
  *) die "the worker is '$state', which this script will not act on (terminated instances are never recreated here; see docs/operations.md)." ;;
esac

say "Waiting for EC2 to report it running and passing status checks (this can take a few minutes)..."
aws ec2 wait instance-running --region "$AWS_REGION" --instance-ids "$WORKER_INSTANCE_ID" \
  || die "timed out waiting for the worker to reach 'running'. Check the EC2 console."
aws ec2 wait instance-status-ok --region "$AWS_REGION" --instance-ids "$WORKER_INSTANCE_ID" \
  || die "the worker is running but EC2 status checks have not passed. Check the EC2 console; services may still be starting."
say "EC2: running, status checks passed."

verified=no
attempt=0
while [ "$attempt" -lt 12 ]; do
  ping=$(aws ssm describe-instance-information --region "$AWS_REGION" \
    --filters "Key=InstanceIds,Values=$WORKER_INSTANCE_ID" --query 'InstanceInformationList[0].PingStatus' --output text 2>/dev/null || true)
  if [ "$ping" = Online ]; then verified=ssm; break; fi
  attempt=$((attempt + 1))
  sleep "${START_WORKER_POLL_SECONDS:-10}"
done
if [ "$verified" = ssm ] && [ -n "$DASHBOARD_URL" ] && command -v curl >/dev/null 2>&1; then
  # No --fail on purpose: any HTTP answer (even 401) proves the dashboard is serving. With vpn access this only succeeds from a tailnet device.
  if curl --silent --output /dev/null --max-time 8 "$DASHBOARD_URL/api/v1/session"; then verified=dashboard; fi
fi

case "$verified" in
  dashboard) say "Dashboard: answering at $DASHBOARD_URL" ;;
  ssm) say "Host: reachable through Session Manager. Dashboard readiness was not verified from this machine." ;;
  *) say "EC2 is running, but application readiness has NOT been verified (the SSM agent has not reported in yet)." ;;
esac
if [ "$verified" != dashboard ]; then
  if [ -n "$DASHBOARD_URL" ]; then
    say "Dashboard: $DASHBOARD_URL"
  else
    say "Dashboard: not published (private access). Open it with:"
    say "  $PORT_FORWARD"
    say "  then browse to http://localhost:8080"
  fi
fi
cat <<EOT

Services resume on their own against the saved workspace and database. Sessions that were open at
shutdown are not resumed automatically; reconnect with:  lab opencode --workspace <name>
The GPU stays as it was: it starts only on an inference request or when you start it from the dashboard.

If the dashboard does not come up:
  aws ssm start-session --region $AWS_REGION --target $WORKER_INSTANCE_ID
  sudo systemctl status lab-control lab-gateway; sudo journalctl -u lab-startup -n 100
EOT
