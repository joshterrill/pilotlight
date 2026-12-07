#!/usr/bin/env bash
set -Eeuo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_tools aws jq terraform
load_lab_env
check_account
[ -f "$ENV_DIR/backend.hcl" ] || die "no backend.hcl: run ./init.sh --stage state"
[ -f "$ENV_DIR/terraform.tfvars" ] || die "no terraform.tfvars: run ./init.sh"
PLAN="$ENV_DIR/lab.tfplan"

case "${1:-}" in
  plan)
    [ -f "$ENV_DIR/release.auto.tfvars.json" ] || die "no release pinned yet: run make release"
    terraform -chdir="$ENV_DIR" init -input=false -backend-config=backend.hcl >/dev/null
    terraform -chdir="$ENV_DIR" plan -input=false -out="$PLAN"
    say ""
    say "Saved to ${PLAN#"$ROOT"/}. Review it, then: make apply"
    say "Changing an AMI, an instance type or user data restarts or replaces that instance. A stopped GPU is never started by a plan or apply."
    ;;
  apply)
    [ -f "$PLAN" ] || die "no saved plan: run make plan and review it first"
    confirm_cloud "apply the reviewed Terraform plan (creates or changes billable AWS resources)"
    log=$(mktemp)
    trap 'rm -f "$log"' EXIT
    if ! terraform -chdir="$ENV_DIR" apply -input=false "$PLAN" 2>&1 | tee "$log"; then
      reason=""
      case "$(cat "$log")" in
        *InsufficientInstanceCapacity*) reason="AWS has no spare capacity for that instance type in $(cfg availability_zone) right now. Nothing is wrong with your account or settings." ;;
        *VcpuLimitExceeded* | *InstanceLimitExceeded*) reason="The instance needs more vCPUs than this account's quota allows." ;;
        *"not supported in your requested Availability Zone"*) reason="That instance type is not available in $(cfg availability_zone)." ;;
      esac
      if [ -n "$reason" ]; then
        say ""
        say "$reason"
        say "Whatever was created before the error is kept and billed (the worker and the volumes, if they exist)."
        say "Either wait and run 'make plan && make apply' again, or switch to something this account can use:"
        say "  ./init.sh --stage capacity     looks up other zones, GPU types and regions, and lets you pick one"
        if [ -t 0 ] && [ -t 1 ]; then
          printf 'Look them up now? [y/N]: '
          IFS= read -r reply || reply=""
          case "$reply" in y | Y | yes | YES) exec "$ROOT/init.sh" --stage capacity ;; esac
        fi
      fi
      die "terraform apply did not finish. After fixing the cause: make plan && make apply"
    fi
    rm -f "$PLAN"
    say ""
    say "Applied. The GPU provisions itself and then stops after 15 idle minutes. Next: make verify"
    ;;
  destroy-plan)
    terraform -chdir="$ENV_DIR" init -input=false -backend-config=backend.hcl >/dev/null
    terraform -chdir="$ENV_DIR" plan -input=false -destroy || true
    say ""
    say "Nothing was destroyed. The data volumes and buckets are protected (prevent_destroy) and termination"
    say "protection is on, so the plan above reports them as errors by design. To decommission, see"
    say "scripts/destroy-lab.sh --help and docs/operations.md."
    ;;
  *) die "usage: tf.sh plan | apply | destroy-plan" ;;
esac
