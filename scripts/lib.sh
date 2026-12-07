#!/usr/bin/env bash
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
ENV_DIR="$ROOT/infra/environments/lab"
BOOT_DIR="$ROOT/infra/bootstrap"
LAB_CONFIG="$ROOT/.lab/config.env"
export ROOT ENV_DIR BOOT_DIR

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }
ok() { printf '  ok    %s\n' "$*"; }
bad() { printf '  FAIL  %s\n' "$*"; FAILURES=$((${FAILURES:-0} + 1)); }
skip() { printf '  --    %s\n' "$*"; }

cfg() { [ -f "$LAB_CONFIG" ] && sed -n "s/^$1=//p" "$LAB_CONFIG" | tail -1; }

tool_hint() {
  case "$1" in
    bun) echo "Install: https://bun.sh" ;;
    uv) echo "Install: https://docs.astral.sh/uv/" ;;
    terraform) echo "Install Terraform 1.11 or newer." ;;
    aws) echo "Install the AWS CLI v2." ;;
    *) echo "'make doctor' lists everything that is needed." ;;
  esac
}

require_tools() {
  local tool
  for tool in "$@"; do command -v "$tool" >/dev/null 2>&1 || die "$tool is required but is not on your PATH. $(tool_hint "$tool") If you just installed it, open a new terminal first."; done
}

load_lab_env() {
  [ -f "$LAB_CONFIG" ] || die "this clone is not set up yet: run ./init.sh first"
  export AWS_PROFILE="${AWS_PROFILE:-$(cfg aws_profile)}"
  export AWS_REGION="${AWS_REGION:-$(cfg aws_region)}"
  export AWS_DEFAULT_REGION="$AWS_REGION"
  LAB_PROJECT=$(cfg project)
  LAB_ENVIRONMENT=$(cfg environment)
  LAB_PREFIX="/$LAB_PROJECT/$LAB_ENVIRONMENT"
  export LAB_PROJECT LAB_ENVIRONMENT LAB_PREFIX
}

check_account() {
  local account
  account=$(aws sts get-caller-identity --query Account --output text 2>&1) \
    || die "AWS credentials are missing or expired ($account). For SSO: aws sso login --profile $AWS_PROFILE"
  if [ -n "$(cfg aws_account_id)" ] && [ "$account" != "$(cfg aws_account_id)" ]; then
    die "credentials are for account $account, but this lab was set up for $(cfg aws_account_id)"
  fi
  LAB_ACCOUNT=$account
  export LAB_ACCOUNT
}

confirm_cloud() {
  say ""
  say "About to: $1"
  say "  account $LAB_ACCOUNT · region $AWS_REGION · environment $LAB_ENVIRONMENT · profile $AWS_PROFILE"
  local reply=""
  while [ -z "$reply" ]; do
    printf 'Type "%s" and press Enter to continue (anything else cancels): ' "$LAB_ENVIRONMENT"
    IFS= read -r reply || die "not confirmed; nothing was changed"
    [ -n "$reply" ] || say "  Nothing was typed. Enter alone does not confirm."
  done
  [ "$reply" = "$LAB_ENVIRONMENT" ] || die "not confirmed; nothing was changed"
}

tf_output() {
  terraform -chdir="$ENV_DIR" output -json 2>/dev/null | jq -r --arg name "$1" '.[$name].value // empty'
}

ssm_run() {
  local instance=$1 command_id status
  shift
  command_id=$(aws ssm send-command --instance-ids "$instance" --document-name AWS-RunShellScript \
    --parameters "$(jq -n --arg command "$*" '{commands: [$command], executionTimeout: ["900"]}')" \
    --query Command.CommandId --output text) || die "could not send the command (is the instance running and SSM-managed?)"
  while :; do
    status=$(aws ssm get-command-invocation --command-id "$command_id" --instance-id "$instance" --query Status --output text 2>/dev/null || echo Pending)
    case "$status" in Pending | InProgress | Delayed) sleep 2 ;; *) break ;; esac
  done
  aws ssm get-command-invocation --command-id "$command_id" --instance-id "$instance" --query StandardOutputContent --output text
  if [ "$status" != Success ]; then
    aws ssm get-command-invocation --command-id "$command_id" --instance-id "$instance" --query StandardErrorContent --output text >&2
    return 1
  fi
}
