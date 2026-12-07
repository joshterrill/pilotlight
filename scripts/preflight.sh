#!/usr/bin/env bash
set -Eeuo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_tools aws jq terraform
load_lab_env
check_account
FAILURES=0
alternatives=0

worker_type=$(cfg worker_instance_type)
gpu_type=$(cfg gpu_instance_type)
zone=$(cfg availability_zone)
say "Preflight for $LAB_PROJECT/$LAB_ENVIRONMENT in account $LAB_ACCOUNT, $AWS_REGION ($zone)"

say "Instance types offered in $zone:"
for type in "$worker_type" "$gpu_type"; do
  offered=$(aws ec2 describe-instance-type-offerings --location-type availability-zone \
    --filters "Name=instance-type,Values=$type" "Name=location,Values=$zone" --query 'length(InstanceTypeOfferings)' --output text)
  if [ "$offered" = 1 ]; then ok "$type"; else bad "$type is not offered in $zone"; alternatives=1; fi
done
skip "offered is not reserved: a start can still fail with InsufficientInstanceCapacity"

say "vCPU quotas:"
vcpus() { aws ec2 describe-instance-types --instance-types "$1" --query 'InstanceTypes[0].VCpuInfo.DefaultVCpus' --output text; }
quota() { aws service-quotas get-service-quota --service-code ec2 --quota-code "$1" --query Quota.Value --output text 2>/dev/null | cut -d. -f1; }
check_quota() { # name quota-code needed
  local have
  have=$(quota "$2")
  if [ -z "$have" ] || [ "$have" = None ]; then skip "$1: could not read quota $2 (check Service Quotas manually; need >= $3)"
  elif [ "$have" -ge "$3" ]; then ok "$1: $have vCPUs available to the account, $3 needed"
  else bad "$1: quota is $have vCPUs but $3 are needed — request an increase for quota $2, or use a smaller type"; alternatives=1; fi
}
case "$gpu_type" in g* | vt*) check_quota "Running On-Demand G and VT instances" L-DB2E81BA "$(vcpus "$gpu_type")" ;; p*) check_quota "Running On-Demand P instances" L-417A185B "$(vcpus "$gpu_type")" ;; *) skip "no quota rule known for $gpu_type family" ;; esac
check_quota "Running On-Demand Standard instances" L-1216C47A "$(vcpus "$worker_type")"

say "Machine images:"
for pair in "worker:$(cfg worker_ami_id)" "gpu:$(cfg gpu_ami_id)"; do
  role=${pair%%:*}; ami=${pair#*:}
  info=$(aws ec2 describe-images --image-ids "$ami" --query 'Images[0].[State,Architecture,RootDeviceType,Name]' --output text 2>/dev/null || true)
  case "$info" in
    available*x86_64*ebs*) ok "$role $ami ($(printf '%s' "$info" | cut -f4))" ;;
    *) bad "$role AMI $ami is not an available x86_64 EBS image in $AWS_REGION (run ./init.sh --stage discover)" ;;
  esac
done

say "Storage to be provisioned (gp3, encrypted):"
ok "worker $(cfg worker_root_gib) + $(cfg worker_data_gib) GiB; GPU $(cfg gpu_root_gib) + $(cfg gpu_model_gib) GiB at $(cfg gpu_model_iops) IOPS / $(cfg gpu_model_throughput_mibps) MiB/s"

say "Dashboard access:"
case "$(cfg access_mode)" in
  public)
    domain=$(cfg dashboard_domain)
    zone=$(cfg route53_zone_id)
    ok "public: https://$domain, with ports 80 and 443 open on the worker"
    if [ -z "$zone" ]; then
      skip "no Route 53 zone given: after 'make apply', point an A record for $domain at the dashboard_public_ip output"
    else
      zone_name=$(aws route53 get-hosted-zone --id "$zone" --query HostedZone.Name --output text 2>/dev/null || true)
      zone_name=${zone_name%.}
      case ".$domain" in
        *".$zone_name") if [ -n "$zone_name" ]; then ok "hosted zone $zone ($zone_name) contains $domain"; else bad "cannot read hosted zone $zone"; fi ;;
        *) bad "hosted zone $zone is $zone_name, which does not contain $domain" ;;
      esac
    fi
    ;;
  vpn) ok "vpn: Tailscale, tailnet only" ;;
  *) ok "private: nothing is published; open the dashboard with the dashboard_port_forward output" ;;
esac

say "Secrets registered under $LAB_PREFIX (names only):"
present=$(aws ssm describe-parameters --parameter-filters "Key=Name,Option=BeginsWith,Values=$LAB_PREFIX/" --query 'Parameters[].Name' --output text | tr '\t' '\n')
required="worker/operator-credential worker/control-client-cert worker/control-client-key worker/gateway-client-cert worker/gateway-client-key gpu/server-cert gpu/server-key shared/ca-cert"
if [ "$(cfg access_mode)" = vpn ]; then required="worker/tailscale-auth-key $required"; fi
for name in $required; do
  if printf '%s\n' "$present" | grep -qx "$LAB_PREFIX/$name"; then ok "$name"; else bad "$name is missing (run ./init.sh --stage secrets)"; fi
done
if printf '%s\n' "$present" | grep -qx "$LAB_PREFIX/gpu/hf-token"; then ok "gpu/hf-token"; else skip "gpu/hf-token not set (only needed for gated models)"; fi

say "State and release:"
if [ -f "$ENV_DIR/backend.hcl" ]; then ok "backend.hcl present"; else bad "no backend.hcl (run ./init.sh --stage state)"; fi
if [ -f "$ENV_DIR/release.auto.tfvars.json" ]; then ok "release $(jq -r .release_version "$ENV_DIR/release.auto.tfvars.json") pinned ($(jq -r .release_sha256 "$ENV_DIR/release.auto.tfvars.json" | cut -c1-12)…)"; else skip "no release published yet: that is the next step (make release)"; fi

say "Prices:"
if [ -f "$ROOT/config/pricing.json" ]; then ok "rate file config/pricing.json (as of $(jq -r .as_of "$ROOT/config/pricing.json"), source: $(jq -r .source "$ROOT/config/pricing.json"))"
else skip "no config/pricing.json: the dashboard will show usage but no dollar estimates (copy config/pricing.example.json)"; fi

say ""
if [ "$FAILURES" -gt 0 ]; then
  if [ "$alternatives" -eq 1 ]; then
    say "./init.sh --stage capacity looks up other zones, GPU types and regions this account can use, and switches to the one you pick."
    if [ -t 0 ] && [ -t 1 ]; then
      printf 'Look them up now? [y/N]: '
      IFS= read -r reply || reply=""
      case "$reply" in y | Y | yes | YES) exec "$ROOT/init.sh" --stage capacity ;; esac
    fi
  fi
  die "$FAILURES check(s) failed; fix them before going on"
fi
if [ -f "$ENV_DIR/release.auto.tfvars.json" ]; then say "Preflight passed. Next: make plan"; else say "Preflight passed. Next: make release"; fi
