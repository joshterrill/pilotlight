#!/usr/bin/env bash
# Interactive setup for your own copy of the lab. Run it once after cloning; re-run any time.
#
#   ./init.sh                  walk through everything
#   ./init.sh --stage NAME     run one stage: tools | project | aws | settings | discover | state | secrets
#   ./init.sh --stage capacity look up other zones, GPU types and regions that would work, and switch to one
#   ./init.sh --no-aws         only write local config files; make no AWS or Terraform calls
#   ./init.sh --defaults       no prompts: take defaults, saved answers and LAB_INIT_<NAME> variables
#
# Every question shows its default (the specification's values, read from the Terraform variables). Answers
# are saved in .lab/config.env so the next run starts from them. Nothing that creates AWS resources or
# uploads a secret happens without an explicit "yes". Secrets are read without echo and are never written to
# this repository, to your shell history, or to a command line.
#
# Works with the bash 3.2 that macOS ships.
set -Eeuo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
LAB_DIR="$ROOT/.lab"
CONFIG="$LAB_DIR/config.env"
ENV_DIR="$ROOT/infra/environments/lab"
BOOT_DIR="$ROOT/infra/bootstrap"
VARIABLES_TF="$ENV_DIR/variables.tf"
STAGES="tools project aws settings discover state secrets"

DEFAULTS=0
NO_AWS=0
ONLY_STAGE=""

usage() {
  sed -n '2,15p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
  case "$1" in
    --defaults) DEFAULTS=1 ;;
    --no-aws) NO_AWS=1 ;;
    --stage)
      [ $# -ge 2 ] || { echo "error: --stage needs a name ($STAGES)" >&2; exit 64; }
      ONLY_STAGE=$2
      shift
      ;;
    -h | --help) usage; exit 0 ;;
    *) echo "error: unknown option '$1' (try --help)" >&2; exit 64 ;;
  esac
  shift
done
if [ -n "$ONLY_STAGE" ]; then
  case " $STAGES capacity " in *" $ONLY_STAGE "*) ;; *) echo "error: unknown stage '$ONLY_STAGE' (one of: $STAGES capacity)" >&2; exit 64 ;; esac
fi

if [ -t 1 ]; then BOLD=$(printf '\033[1m'); DIM=$(printf '\033[2m'); RESET=$(printf '\033[0m'); else BOLD=""; DIM=""; RESET=""; fi
say() { printf '%s\n' "$*"; }
heading() { printf '\n%s== %s ==%s\n' "$BOLD" "$*" "$RESET"; }
note() { printf '%s%s%s\n' "$DIM" "$*" "$RESET"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

cleanup() { rm -f "$LAB_DIR"/tmp.* 2>/dev/null || true; }
trap cleanup EXIT

mkdir -p "$LAB_DIR"
chmod 700 "$LAB_DIR"
touch "$CONFIG"

cfg_get() {
  sed -n "s/^$1=//p" "$CONFIG" | tail -1
}

cfg_set() {
  local temp="$LAB_DIR/tmp.config.$$"
  grep -v "^$1=" "$CONFIG" >"$temp" || true
  printf '%s=%s\n' "$1" "$2" >>"$temp"
  mv "$temp" "$CONFIG"
}

# Line-based parse of HCL: it relies on every scalar `default = ...` in variables.tf being on one line.
tf_default() {
  awk -v name="$1" '
    $1 == "variable" && $2 == "\"" name "\"" { inside = 1; next }
    inside && $1 == "default" { sub(/^[^=]*=[ \t]*/, ""); gsub(/^"|"$/, ""); print; exit }
    inside && /^}/ { exit }
  ' "$VARIABLES_TF"
}

upper() { printf '%s' "$1" | tr '[:lower:]' '[:upper:]'; }

v_any() { [ -n "$1" ]; }
v_optional() { return 0; }
v_name() { [[ "$1" =~ ^[a-z][a-z0-9-]{1,30}$ ]]; }
v_region() { [[ "$1" =~ ^[a-z]{2}(-[a-z]+)+-[0-9]$ ]]; }
v_instance() { [[ "$1" =~ ^[a-z0-9-]+\.[a-z0-9]+$ ]]; }
v_ami() { [[ "$1" =~ ^ami-[0-9a-f]{8,17}$ ]]; }
v_cidr() { [[ "$1" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}/[0-9]{1,2}$ ]]; }
v_domain() { [[ "$1" =~ ^[a-z0-9][a-z0-9.-]+\.[a-z]{2,}$ ]]; }
v_hostname() { [[ "$1" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]]; }
v_emails() { [[ "$1" =~ ^[^@[:space:],]+@[^@[:space:],]+(,[[:space:]]*[^@[:space:],]+@[^@[:space:],]+)*$ ]]; }
v_emails_optional() { [ -z "$1" ] || v_emails "$1"; }
v_yesno() { [[ "$1" =~ ^(yes|no)$ ]]; }
v_class() { [[ "$1" =~ ^(production|test)$ ]]; }
v_network() { [[ "$1" =~ ^(public|private_nat)$ ]]; }
v_access() { [[ "$1" =~ ^(private|public|vpn)$ ]]; }
v_domain_optional() { [ -z "$1" ] || v_domain "$1"; }
v_zone_optional() { [ -z "$1" ] || [[ "$1" =~ ^Z[A-Z0-9]{1,40}$ ]]; }
v_money_optional() { [ -z "$1" ] || [[ "$1" =~ ^[0-9]+(\.[0-9]+)?$ ]]; }
# The value is the last argument (v_int MIN MAX VALUE): ask() appends it after the validator's own arguments.
v_int() { [[ "$3" =~ ^[0-9]+$ ]] && [ "$3" -ge "$1" ] && [ "$3" -le "$2" ]; }

ANSWER=""
ask() {
  local key=$1 question=$2 fallback=$3
  shift 3
  local env_name saved shown value
  env_name="LAB_INIT_$(upper "$key")"
  saved=$(cfg_get "$key")
  shown=${saved:-$fallback}
  value=${!env_name:-}

  if [ -n "$value" ] || [ "$DEFAULTS" -eq 1 ]; then
    value=${value:-$shown}
    "$@" "$value" 2>/dev/null || die "invalid value for $key: '$value' (set $env_name)"
  else
    while :; do
      if [ -n "$shown" ]; then printf '%s [%s]: ' "$question" "$shown"; else printf '%s: ' "$question"; fi
      IFS= read -r value || die "input ended while asking for $key"
      value=${value:-$shown}
      if "$@" "$value" 2>/dev/null; then break; fi
      say "  That is not a valid value for $key. Please try again."
    done
  fi
  ANSWER=$value
  cfg_set "$key" "$value"
}

ask_tf() {
  local var=$1 question=$2
  shift 2
  ask "$var" "$question" "$(tf_default "$var")" "$@"
}

confirm() {
  local env_name reply
  env_name="LAB_INIT_CONFIRM_$(upper "$1")"
  reply=${!env_name:-}
  if [ -z "$reply" ]; then
    [ "$DEFAULTS" -eq 1 ] && return 1
    printf '%s [y/N]: ' "$2"
    IFS= read -r reply || return 1
  fi
  case "$reply" in y | Y | yes | YES) return 0 ;; *) return 1 ;; esac
}

SECRET=""
read_secret() {
  local env_name
  env_name="LAB_INIT_SECRET_$(upper "$1")"
  SECRET=${!env_name:-}
  if [ -z "$SECRET" ] && [ "$DEFAULTS" -eq 0 ]; then
    printf '%s (input hidden, Enter to skip): ' "$2"
    IFS= read -rs SECRET || SECRET=""
    printf '\n'
  fi
}

aws_in() {
  local region=$1
  shift
  aws --profile "$(cfg_get aws_profile)" --region "$region" "$@"
}

aws_cli() {
  aws_in "$(cfg_get aws_region)" "$@"
}

zones_offering() { # region instance-type
  aws_in "$1" ec2 describe-instance-type-offerings --location-type availability-zone \
    --filters "Name=instance-type,Values=$2" --query 'InstanceTypeOfferings[].Location' --output text | tr '\t' '\n' | sed '/^$/d' | sort
}

common_zones() { # region worker-type gpu-type -> zones offering both, space-separated
  zones_offering "$1" "$2" >"$LAB_DIR/tmp.zones-worker.$$.$1"
  zones_offering "$1" "$3" >"$LAB_DIR/tmp.zones-gpu.$$.$1"
  comm -12 "$LAB_DIR/tmp.zones-worker.$$.$1" "$LAB_DIR/tmp.zones-gpu.$$.$1" | tr '\n' ' ' | sed 's/ *$//'
}

# Empty when the quota cannot be read (no permission, or a family with no known quota code).
quota_vcpus() { # region instance-type
  local code=""
  case "$2" in g* | vt*) code=L-DB2E81BA ;; p*) code=L-417A185B ;; esac
  [ -n "$code" ] || return 0
  aws_in "$1" service-quotas get-service-quota --service-code ec2 --quota-code "$code" --query Quota.Value --output text 2>/dev/null \
    | cut -d. -f1 | grep -E '^[0-9]+$' || true
}

vcpus_of() { # region instance-type
  aws_in "$1" ec2 describe-instance-types --instance-types "$2" --query 'InstanceTypes[0].VCpuInfo.DefaultVCpus' --output text 2>/dev/null \
    | grep -E '^[0-9]+$' || true
}

REGION_CHANGED=0
set_region() {
  local old
  old=$(cfg_get aws_region)
  [ "$1" != "$old" ] || return 0
  # Buckets made by the state stage stay where they were created; S3 is reachable from every region.
  if [ -n "$(cfg_get release_bucket)" ] && [ -z "$(cfg_get state_region)" ]; then cfg_set state_region "$old"; fi
  cfg_set aws_region "$1"
  # Zones and image IDs only exist in the region they were looked up in.
  cfg_set availability_zone ""
  cfg_set worker_ami_id ""
  cfg_set gpu_ami_id ""
  REGION_CHANGED=1
}

stage_tools() {
  heading "Tools"
  local missing=0 tool
  for tool in jq openssl terraform aws; do
    if [ "$tool" = aws ] && [ "$NO_AWS" -eq 1 ]; then continue; fi
    if command -v "$tool" >/dev/null 2>&1; then
      say "  found $tool"
    else
      warn "$tool is required but not installed"
      missing=1
    fi
  done
  for tool in bun uv; do
    command -v "$tool" >/dev/null 2>&1 || note "  $tool not found: needed later for 'make build' and 'make test', not for this setup"
  done
  [ "$missing" -eq 0 ] || die "install the missing tools and run ./init.sh again ('make doctor' lists them and where to get them)"
  if [ "$NO_AWS" -eq 0 ]; then
    local tf_version
    tf_version=$(terraform version -json | jq -r .terraform_version)
    case "$tf_version" in
      0.* | 1.[0-9].* | 1.10.*) die "Terraform $tf_version is too old; 1.11 or newer is required (S3 state locking)" ;;
    esac
    aws --version 2>&1 | grep -q '^aws-cli/2' || die "AWS CLI v2 is required"
  fi
}

stage_project() {
  heading "Project"
  ask_tf project "Project name (prefixes every resource)" v_name
  ask_tf environment "Environment name" v_name
  ask_tf environment_class "Environment class (production enforces the 900 s GPU idle cutoff; test allows shorter)" v_class
  ask owner "Owner tag (who is responsible for these resources)" "" v_any
}

stage_aws() {
  heading "AWS access"
  local old_region
  old_region=$(cfg_get aws_region)
  ask_tf aws_region "AWS region" v_region
  if [ -n "$old_region" ] && [ "$ANSWER" != "$old_region" ]; then
    cfg_set aws_region "$old_region"
    set_region "$ANSWER"
    note "  The zone and machine images belonged to $old_region: './init.sh --stage discover' picks them for $ANSWER."
  fi
  if [ "$NO_AWS" -eq 1 ]; then
    ask aws_profile "AWS CLI profile to deploy with" "default" v_any
    note "  --no-aws: skipping credential check"
    return
  fi
  local profiles
  profiles=$(aws configure list-profiles 2>/dev/null | tr '\n' ' ')
  say "  Existing AWS CLI profiles: ${profiles:-none}"
  say "  Enter an existing profile name, or a new name to create one."
  ask aws_profile "AWS CLI profile to deploy with" "$(cfg_get aws_profile)" v_any
  local profile=$ANSWER
  case " $profiles " in
    *" $profile "*) ;;
    *)
      [ "$DEFAULTS" -eq 0 ] || die "AWS profile '$profile' does not exist; create it first or run interactively"
      say "  Profile '$profile' does not exist yet."
      if confirm sso "Create it with IAM Identity Center (SSO)? Answer no to enter access keys instead"; then
        aws configure sso --profile "$profile"
      else
        aws configure --profile "$profile"
      fi
      ;;
  esac

  local account arn
  if ! account=$(aws_cli sts get-caller-identity --query Account --output text 2>"$LAB_DIR/tmp.sts.$$"); then
    if grep -qi 'sso\|token\|expired' "$LAB_DIR/tmp.sts.$$" && [ "$DEFAULTS" -eq 0 ] && confirm sso_login "Credentials for '$profile' are missing or expired. Run 'aws sso login --profile $profile' now?"; then
      aws sso login --profile "$profile"
      account=$(aws_cli sts get-caller-identity --query Account --output text) || die "still cannot authenticate with profile '$profile'"
    else
      die "cannot authenticate with profile '$profile': $(cat "$LAB_DIR/tmp.sts.$$"). If it is an SSO profile, run: aws sso login --profile $profile"
    fi
  fi
  arn=$(aws_cli sts get-caller-identity --query Arn --output text)
  say "  Account:  $account"
  say "  Identity: $arn"
  confirm account "Deploy the lab into AWS account $account?" || die "stopped: nothing was changed. Choose another profile and run ./init.sh again"
  cfg_set aws_account_id "$account"
}

stage_settings() {
  heading "Instances and storage"
  ask_tf worker_instance_type "Worker instance type (always-on CPU host)" v_instance
  ask_tf gpu_instance_type "GPU instance type (on-demand inference host)" v_instance
  ask_tf worker_root_gib "Worker root volume, GiB" v_int 20 500
  ask_tf worker_data_gib "Worker data volume (/srv/lab), GiB" v_int 50 16384
  ask_tf gpu_root_gib "GPU root volume, GiB" v_int 75 1000
  ask_tf gpu_model_gib "GPU model volume (/srv/models), GiB" v_int 200 16384
  ask_tf gpu_model_iops "GPU model volume IOPS (3000 included; more is billed)" v_int 3000 16000
  ask_tf gpu_model_throughput_mibps "GPU model volume throughput, MiB/s (125 included; more is billed)" v_int 125 1000

  heading "GPU idle shutdown"
  say "  The GPU powers itself off after this many seconds without inference, downloads or other real work."
  ask_tf gpu_idle_seconds "Idle cutoff, seconds" v_int 60 3600
  if [ "$ANSWER" != 900 ] && [ "$(cfg_get environment_class)" != test ]; then
    say "  The specification requires 900 seconds in production. A different value is a deliberate exception."
    confirm nonstandard_idle "Approve an idle cutoff of $ANSWER seconds for this production environment?" \
      || die "idle cutoff must be 900 in production (or set the environment class to test)"
    cfg_set approve_nonstandard_idle true
  else
    cfg_set approve_nonstandard_idle false
  fi

  heading "Network"
  say "  How the instances reach the internet. How you reach the dashboard is the next question."
  ask_tf network_mode "Network mode: public (outbound-only public IPs, no NAT cost) or private_nat (NAT gateway, extra cost)" v_network
  ask customize_network "Change the VPC addressing? (yes/no)" "no" v_yesno
  if [ "$ANSWER" = yes ]; then
    ask_tf vpc_cidr "VPC CIDR" v_cidr
    ask_tf subnet_cidr "Lab subnet CIDR" v_cidr
    ask_tf worker_host_number "Worker host number within the subnet" v_int 4 250
    ask_tf gpu_host_number "GPU host number within the subnet" v_int 4 250
  else
    local var
    for var in vpc_cidr subnet_cidr worker_host_number gpu_host_number; do cfg_set "$var" "$(tf_default "$var")"; done
  fi

  heading "Dashboard access"
  say "  private  Nothing is published. You open the dashboard through an AWS Session Manager port-forward (or a"
  say "           VPN or proxy you set up yourself) and sign in with a generated password."
  say "  public   https://<your domain>, reachable from the internet, protected by the generated password."
  say "  vpn      Tailscale: reachable only from your tailnet. Needs a Tailscale account and its client."
  ask_tf access_mode "Dashboard access: private, public or vpn" v_access
  case "$ANSWER" in
    private)
      ask proxy_domain "Host name of an HTTPS proxy you will run yourself (empty for none)" "" v_domain_optional
      ;;
    public)
      [ "$(cfg_get network_mode)" = public ] || die "public access needs network mode 'public' (the worker must have a public address). Run ./init.sh again and change one of the two"
      say "  You need a domain whose DNS you control. The worker gets a fixed public address; if the domain is in"
      say "  Route 53, give its hosted zone ID and the record is created for you. Otherwise you add one A record."
      ask dashboard_domain "Domain for the dashboard, e.g. lab.example.com" "" v_domain
      ask route53_zone_id "Route 53 hosted zone ID for that domain (empty: you add the A record yourself)" "" v_zone_optional
      ;;
    vpn)
      say "  The dashboard is reachable only over your tailnet, and only by the login(s) you list here."
      ask operator_logins "Your Tailscale login (comma-separate several)" "" v_emails
      ask_tf tailnet_hostname "Tailscale machine name for the worker" v_hostname
      ask tailnet_domain "Your tailnet's MagicDNS domain (Tailscale admin console > DNS), e.g. tail1234.ts.net" "" v_domain
      ;;
  esac

  heading "Optional extras"
  ask enable_search "Run a local SearXNG for agent web search? (yes/no)" "yes" v_yesno
  ask enable_watchdog "Deploy an AWS-side alert for a GPU left running too long? (yes/no)" "no" v_yesno
  ask monthly_budget_usd "AWS Budgets monthly alert amount in USD (empty for none)" "" v_money_optional
  if [ "$(cfg_get enable_watchdog)" = yes ] || [ -n "$(cfg_get monthly_budget_usd)" ]; then
    ask alert_emails "Email address(es) for AWS alerts" "$(cfg_get operator_logins)" v_emails
  else
    cfg_set alert_emails ""
  fi
}

# choose_capacity [required]: look up zones, GPU types and regions this account can use and switch to the one
# picked. With "required" the current choice cannot work, so keeping it is not offered.
choose_capacity() {
  local required=${1:-} region zone worker_type gpu_type need quota deployed=0 options="$LAB_DIR/tmp.options.$$"
  local candidate found limit type vcpus gpus name memory current_memory type_zones pick rank count=0 choice="" kind last_kind="" label line
  region=$(cfg_get aws_region)
  zone=$(cfg_get availability_zone)
  worker_type=$(cfg_get worker_instance_type)
  gpu_type=$(cfg_get gpu_instance_type)
  : >"$options"
  say "  Looking up what AWS offers this account (read-only, a few seconds) ..."
  if [ -n "$(AWS_PROFILE=$(cfg_get aws_profile) AWS_REGION=$region terraform -chdir="$ENV_DIR" state list 2>/dev/null | head -1)" ]; then deployed=1; fi
  need=$(vcpus_of "$region" "$gpu_type")
  quota=$(quota_vcpus "$region" "$gpu_type")

  if [ "$deployed" -eq 0 ] && { [ -z "$need" ] || [ -z "$quota" ] || [ "$quota" -ge "$need" ]; }; then
    for candidate in $(common_zones "$region" "$worker_type" "$gpu_type"); do
      [ "$candidate" != "$zone" ] || continue
      printf 'zone\t%s\t%s\t%s\t%s\n' "$region" "$candidate" "$gpu_type" "$candidate" >>"$options"
    done
  fi

  # shellcheck disable=SC2016  # backticks are JMESPath literals, not shell
  aws_cli ec2 describe-instance-types --filters "Name=instance-type,Values=g*,p*" "Name=processor-info.supported-architecture,Values=x86_64" \
    "Name=supported-usage-class,Values=on-demand" --output text \
    --query 'InstanceTypes[?GpuInfo.Gpus[0].Manufacturer==`NVIDIA`].[InstanceType,VCpuInfo.DefaultVCpus,GpuInfo.Gpus[0].Count,GpuInfo.Gpus[0].Name,GpuInfo.TotalGpuMemoryInMiB]' \
    >"$LAB_DIR/tmp.types.$$"
  aws_cli ec2 describe-instance-type-offerings --location-type availability-zone --filters "Name=instance-type,Values=g*,p*" \
    --query 'InstanceTypeOfferings[].[InstanceType,Location]' --output text >"$LAB_DIR/tmp.offers.$$"
  zones_offering "$region" "$worker_type" >"$LAB_DIR/tmp.zones-worker.$$.$region"
  current_memory=$(awk -F'\t' -v type="$gpu_type" '$1 == type { print $5 }' "$LAB_DIR/tmp.types.$$")
  while IFS=$'\t' read -r type vcpus gpus name memory; do
    [ "$type" != "$gpu_type" ] || continue
    [[ "$vcpus" =~ ^[0-9]+$ && "$memory" =~ ^[0-9]+$ ]] || continue
    limit=$(quota_of_family "$region" "$type")
    [ -z "$limit" ] || [ "$vcpus" -le "$limit" ] || continue
    type_zones=$(awk -F'\t' -v type="$type" '$1 == type { print $2 }' "$LAB_DIR/tmp.offers.$$" | sort | comm -12 - "$LAB_DIR/tmp.zones-worker.$$.$region" | tr '\n' ' ')
    [ -n "$type_zones" ] || continue
    case " $type_zones" in
      *" $zone "*) pick=$zone ;;
      *) [ "$deployed" -eq 0 ] || continue; pick=${type_zones%% *} ;;
    esac
    if [ -n "$current_memory" ] && [ "$memory" -lt "$current_memory" ]; then rank=1; label="; less GPU memory than now"; else rank=0; label=""; fi
    printf '%s\t%s\t%s\ttype\t%s\t%s\t%s\t%-14s %s x %s, %s GiB GPU memory, %s vCPUs (%s)%s\n' "$rank" "$memory" "$vcpus" \
      "$region" "$pick" "$type" "$type" "$gpus" "$name" "$((memory / 1024))" "$vcpus" "$pick" "$label"
  done <"$LAB_DIR/tmp.types.$$" | sort -t$'\t' -k1,1n -k2,2nr -k3,3n | head -8 | cut -f4- >>"$options"

  if [ "$deployed" -eq 0 ]; then
    for candidate in $(aws_cli ec2 describe-regions --query 'Regions[].RegionName' --output text | tr '\t' '\n' | sort); do
      [ "$candidate" != "$region" ] || continue
      (
        found=$(common_zones "$candidate" "$worker_type" "$gpu_type")
        [ -n "$found" ] || exit 0
        vcpus=$(vcpus_of "$candidate" "$gpu_type")
        limit=$(quota_vcpus "$candidate" "$gpu_type")
        [ -n "$vcpus" ] && [ -n "$limit" ] && [ "$limit" -ge "$vcpus" ] || exit 0
        printf 'region\t%s\t%s\t%s\t%s (%s), quota %s vCPUs\n' "$candidate" "${found%% *}" "$gpu_type" "$candidate" "$found" "$limit"
      ) >"$LAB_DIR/tmp.region.$$.$candidate" 2>/dev/null &
    done
    wait
    cat "$LAB_DIR"/tmp.region."$$".* 2>/dev/null | sort >>"$options" || true
  fi

  say ""
  say "  Now: $gpu_type in ${zone:-$region}$(awk -F'\t' -v type="$gpu_type" '$1 == type { printf " (%s x %s, %d GiB GPU memory, %s vCPUs)", $3, $4, $5 / 1024, $2 }' "$LAB_DIR/tmp.types.$$")${quota:+; quota $quota vCPUs}."
  if [ ! -s "$options" ]; then
    say "  Nothing else that is offered to this account fits its quota."
    say "  Request a quota increase (Service Quotas > EC2 > Running On-Demand G and VT instances) or try again later."
    [ "$required" != required ] || die "no workable zone, GPU type or region was found"
    return 0
  fi
  say "  Offered to this account and within its quota. AWS has no way to check on-demand capacity in advance, so"
  say "  an option can still fail to start; if it does, run './init.sh --stage capacity' and pick another."
  if [ "$deployed" -eq 1 ]; then
    say "  The lab is already deployed in $zone, so only the GPU type can change here. Moving to another zone or"
    say "  region means removing it first: scripts/destroy-lab.sh --help"
  fi
  while IFS=$'\t' read -r kind _ _ _ label; do
    if [ "$kind" != "$last_kind" ]; then
      case "$kind" in
        zone) say "  Another zone, same region and GPU type:" ;;
        type) say "  Another GPU type in $region:" ;;
        region) say "  Another region, same GPU type:" ;;
      esac
      last_kind=$kind
    fi
    count=$((count + 1))
    printf '   %2d) %s\n' "$count" "$label"
  done <"$options"
  [ "$required" = required ] || say "    0) Keep $gpu_type in ${zone:-$region}"

  choice=${LAB_INIT_CAPACITY_CHOICE:-}
  if [ -z "$choice" ] && [ "$DEFAULTS" -eq 1 ]; then
    [ "$required" != required ] || die "the current choice cannot work; set LAB_INIT_CAPACITY_CHOICE=<number> to pick one of the options above"
    choice=0
  fi
  while :; do
    if [ -z "$choice" ]; then
      if [ "$required" = required ]; then printf 'Choose a number: '; else printf 'Choose a number [0]: '; fi
      IFS= read -r choice || die "input ended while choosing an option"
      [ -n "$choice" ] || [ "$required" = required ] || choice=0
    fi
    if [[ "$choice" =~ ^[0-9]+$ ]] && [ "$choice" -le "$count" ] && { [ "$choice" -ge 1 ] || [ "$required" != required ]; }; then break; fi
    [ -z "${LAB_INIT_CAPACITY_CHOICE:-}" ] || die "invalid value for LAB_INIT_CAPACITY_CHOICE: '$choice' (0-$count)"
    say "  That is not one of the options. Please try again."
    choice=""
  done
  if [ "$choice" -eq 0 ]; then
    note "  Kept $gpu_type in ${zone:-$region}."
    return 0
  fi

  line=$(sed -n "${choice}p" "$options")
  IFS=$'\t' read -r kind candidate pick type _ <<<"$line"
  if [ "$kind" = region ]; then
    set_region "$candidate"
    say "  Region changed from $region to $candidate. Secrets are stored per region, so they must be registered"
    say "  again there. Your S3 buckets, if you have created them, stay in ${region}."
  fi
  cfg_set gpu_instance_type "$type"
  cfg_set availability_zone "$pick"
  say "  Now using $type in $pick."
}

quota_of_family() { # region instance-type -> cached per family, since many candidates share one quota
  local family=other file
  case "$2" in g* | vt*) family=g ;; p*) family=p ;; esac
  file="$LAB_DIR/tmp.quota.$$.$1.$family"
  [ -f "$file" ] || quota_vcpus "$1" "$2" >"$file"
  cat "$file"
}

pin_amis() {
  local ami
  ami=$(aws_cli ssm get-parameter --name /aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id \
    --query Parameter.Value --output text 2>/dev/null || true)
  ask worker_ami_id "Worker AMI (Ubuntu 24.04 LTS x86-64); the ID is pinned" "$ami" v_ami
  ami=$(aws_cli ssm get-parameter --name /aws/service/deeplearning/ami/x86_64/base-oss-nvidia-driver-gpu-ubuntu-24.04/latest/ami-id \
    --query Parameter.Value --output text 2>/dev/null || true)
  if [ -z "$ami" ]; then
    warn "could not look up the Deep Learning Base GPU AMI (Ubuntu 24.04) automatically"
    say "  Find the current 'Deep Learning Base OSS Nvidia Driver GPU AMI (Ubuntu 24.04)' ID for $(cfg_get aws_region) in the EC2 console."
  fi
  ask gpu_ami_id "GPU AMI (Deep Learning Base, NVIDIA driver with Blackwell support); the ID is pinned" "$ami" v_ami
}

stage_discover() {
  heading "Availability zone and machine images"
  if [ "$NO_AWS" -eq 1 ]; then
    note "  --no-aws: skipping discovery. Run './init.sh --stage discover' once you have AWS access."
    return
  fi
  local worker_type gpu_type region zones zone need quota problem attempts=0
  worker_type=$(cfg_get worker_instance_type)
  while :; do
    region=$(cfg_get aws_region)
    gpu_type=$(cfg_get gpu_instance_type)
    zones=$(common_zones "$region" "$worker_type" "$gpu_type")
    need=$(vcpus_of "$region" "$gpu_type")
    quota=$(quota_vcpus "$region" "$gpu_type")
    problem=""
    if [ -z "$zones" ]; then
      problem="no availability zone in $region offers both $worker_type and $gpu_type"
    elif [ -n "$need" ] && [ -n "$quota" ] && [ "$quota" -lt "$need" ]; then
      problem="$gpu_type needs $need vCPUs, but this account's quota for that instance family in $region is $quota"
    fi
    [ -n "$problem" ] || break
    attempts=$((attempts + 1))
    [ "$attempts" -le 3 ] || die "$problem"
    say "  $problem."
    choose_capacity required
  done
  say "  Zones offering both $worker_type and $gpu_type: $zones"
  zone=$(cfg_get availability_zone)
  case " $zones " in
    *" $zone "*) ;;
    *) zone=${zones%% *}; cfg_set availability_zone "" ;;
  esac
  ask availability_zone "Availability zone" "$zone" v_any
  case " $zones " in *" $ANSWER "*) ;; *) die "zone $ANSWER does not offer both instance types" ;; esac
  note "  Offering a type is not a capacity guarantee: starting the GPU can still fail when AWS is out of capacity."
  note "  If that happens, './init.sh --stage capacity' looks up other zones, GPU types and regions you can use."
  pin_amis
}

stage_capacity() {
  heading "Capacity options"
  [ "$NO_AWS" -eq 0 ] || die "--stage capacity needs AWS access to look anything up"
  [ -n "$(cfg_get gpu_instance_type)" ] && [ -n "$(cfg_get aws_profile)" ] || die "run ./init.sh first: there is no saved configuration to find alternatives for"
  choose_capacity
  if [ "$REGION_CHANGED" -eq 1 ]; then
    pin_amis
    stage_secrets
  fi
}

write_tfvars() {
  local file="$ENV_DIR/terraform.tfvars" temp="$LAB_DIR/tmp.tfvars.$$"
  hcl_string() { printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')"; }
  hcl_list() {
    local out="" item rest=$1
    while [ -n "$rest" ]; do
      item=${rest%%,*}
      if [ "$item" = "$rest" ]; then rest=""; else rest=${rest#*,}; fi
      item=$(printf '%s' "$item" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
      [ -n "$item" ] && out="$out${out:+, }$(hcl_string "$item")"
    done
    printf '[%s]' "$out"
  }
  line() { printf '%-28s = %s\n' "$1" "$2"; }
  str() { [ -z "$(cfg_get "$1")" ] || line "$1" "$(hcl_string "$(cfg_get "$1")")"; }
  raw() { [ -z "$(cfg_get "$1")" ] || line "$1" "$(cfg_get "$1")"; }
  bool() { if [ "$(cfg_get "$1")" = yes ] || [ "$(cfg_get "$1")" = true ]; then line "$1" true; else line "$1" false; fi; }
  {
    echo "# Written by ./init.sh on $(date -u +%Y-%m-%d). Re-run ./init.sh to change these; do not commit this file."
    str project; str environment; str environment_class; str owner; str aws_region; str availability_zone
    echo
    str worker_instance_type; str gpu_instance_type; str worker_ami_id; str gpu_ami_id
    raw worker_root_gib; raw worker_data_gib; raw gpu_root_gib; raw gpu_model_gib; raw gpu_model_iops; raw gpu_model_throughput_mibps
    echo
    raw gpu_idle_seconds; bool approve_nonstandard_idle
    echo
    str network_mode; str vpc_cidr; str subnet_cidr; raw worker_host_number; raw gpu_host_number
    echo
    str access_mode
    case "$(cfg_get access_mode)" in
      private) [ -z "$(cfg_get proxy_domain)" ] || line dashboard_domain "$(hcl_string "$(cfg_get proxy_domain)")" ;;
      public) str dashboard_domain; str route53_zone_id ;;
      vpn) line operator_logins "$(hcl_list "$(cfg_get operator_logins)")"; str tailnet_hostname; str tailnet_domain ;;
    esac
    echo
    bool enable_search; bool enable_watchdog; raw monthly_budget_usd
    line alert_emails "$(hcl_list "$(cfg_get alert_emails)")"
    echo
    str release_bucket; str backup_bucket; str deploy_role_arn
  } >"$temp"
  mv "$temp" "$file"
  say "  wrote ${file#"$ROOT"/}"
}

stage_state() {
  heading "Terraform state and artifact storage"
  local account state_region
  account=$(cfg_get aws_account_id)
  state_region=$(cfg_get state_region)
  state_region=${state_region:-$(cfg_get aws_region)}
  {
    echo "# Written by ./init.sh."
    printf 'project     = "%s"\nenvironment = "%s"\nowner       = "%s"\naws_region  = "%s"\n' \
      "$(cfg_get project)" "$(cfg_get environment)" "$(cfg_get owner)" "$state_region"
  } >"$BOOT_DIR/terraform.tfvars"
  say "  wrote ${BOOT_DIR#"$ROOT"/}/terraform.tfvars"
  if [ "$NO_AWS" -eq 1 ]; then
    note "  --no-aws: not creating anything. Run './init.sh --stage state' (or 'make bootstrap-state') later."
    return
  fi
  say "  This creates three private S3 buckets in account $account (state, releases, backups). They cost"
  say "  only what you store in them. No instances are created."
  if ! confirm bootstrap "Create them now?"; then
    note "  Skipped. Run './init.sh --stage state' when you are ready."
    return
  fi
  export AWS_PROFILE AWS_REGION
  AWS_PROFILE=$(cfg_get aws_profile)
  AWS_REGION=$state_region
  terraform -chdir="$BOOT_DIR" init -input=false
  if [ "$DEFAULTS" -eq 1 ]; then terraform -chdir="$BOOT_DIR" apply -input=false -auto-approve; else terraform -chdir="$BOOT_DIR" apply; fi

  local outputs
  outputs=$(terraform -chdir="$BOOT_DIR" output -json)
  cfg_set release_bucket "$(printf '%s' "$outputs" | jq -r .release_bucket.value)"
  cfg_set backup_bucket "$(printf '%s' "$outputs" | jq -r .backup_bucket.value)"
  cfg_set deploy_role_arn "$(printf '%s' "$outputs" | jq -r '.deployer_role_arn.value // empty')"
  cfg_set state_region "$state_region"
  cat >"$ENV_DIR/backend.hcl" <<EOF
# Written by ./init.sh from the infra/bootstrap outputs.
bucket       = "$(printf '%s' "$outputs" | jq -r .state_bucket.value)"
key          = "$(cfg_get environment)/terraform.tfstate"
region       = "$state_region"
encrypt      = true
use_lockfile = true
EOF
  say "  wrote ${ENV_DIR#"$ROOT"/}/backend.hcl"
  terraform -chdir="$ENV_DIR" init -input=false -backend-config=backend.hcl
  note "  Keep infra/bootstrap/terraform.tfstate somewhere safe: it is the record of these buckets."
}

# The value goes stdin -> private temp file -> AWS, never an argument or an environment variable, so it
# cannot land in shell history or a process listing.
put_parameter() {
  local temp="$LAB_DIR/tmp.param.$$"
  (umask 077 && jq -Rs --arg name "$1" --arg type "$2" '{Name: $name, Type: $type, Value: ., Overwrite: true}' >"$temp")
  aws_cli ssm put-parameter --cli-input-json "file://$temp" >/dev/null
  rm -f "$temp"
  say "  stored $1 ($2)"
}

parameter_exists() {
  aws_cli ssm get-parameter --name "$1" --query Parameter.Name --output text >/dev/null 2>&1
}

stage_secrets() {
  heading "Secrets"
  local prefix
  prefix="/$(cfg_get project)/$(cfg_get environment)"
  cfg_set parameter_prefix "$prefix"
  if [ "$NO_AWS" -eq 1 ]; then
    note "  --no-aws: not registering secrets. Run './init.sh --stage secrets' later."
    return
  fi
  say "  Secrets go to SSM Parameter Store under $prefix as SecureString. Each host can read only its own"
  say "  path. They are not written to this repository or to Terraform state."
  if ! confirm secrets "Register secrets in account $(cfg_get aws_account_id) now?"; then
    note "  Skipped. Run './init.sh --stage secrets' before 'make apply'."
    return
  fi

  maybe() {
    if parameter_exists "$1" && ! confirm replace "  $1 already exists. Replace it?"; then
      note "  kept $1"
      return 1
    fi
  }

  if [ "$(cfg_get access_mode)" = vpn ] && maybe "$prefix/worker/tailscale-auth-key"; then
    say "  Tailscale auth key: create a one-time, tagged, short-expiry key in the Tailscale admin console."
    read_secret tailscale_auth_key "  Tailscale auth key"
    if [ -n "$SECRET" ]; then printf '%s' "$SECRET" | put_parameter "$prefix/worker/tailscale-auth-key" SecureString; else warn "no Tailscale key given: the worker cannot join your tailnet until one is registered"; fi
  fi

  if maybe "$prefix/gpu/hf-token"; then
    say "  Hugging Face token: optional, read-only. Needed only for gated or private models."
    read_secret hf_token "  Hugging Face read token"
    if [ -n "$SECRET" ]; then printf '%s' "$SECRET" | put_parameter "$prefix/gpu/hf-token" SecureString; else note "  no Hugging Face token: public models still work"; fi
  fi
  SECRET=""

  if maybe "$prefix/worker/operator-credential"; then
    openssl rand -base64 30 | tr -d '\n' | put_parameter "$prefix/worker/operator-credential" SecureString
  fi
  say "  That operator credential is the dashboard password. It is not shown here; read it when you need it:"
  say "    aws ssm get-parameter --with-decryption --name $prefix/worker/operator-credential --query Parameter.Value --output text --profile $(cfg_get aws_profile) --region $(cfg_get aws_region)"

  if maybe "$prefix/shared/ca-cert"; then
    local pki="$LAB_DIR/pki" gpu_ip empty
    empty=$(mktemp -d "$LAB_DIR/tmp.console.XXXXXX")
    gpu_ip=$(printf 'cidrhost("%s", %s)\n' "$(cfg_get subnet_cidr)" "$(cfg_get gpu_host_number)" | terraform -chdir="$empty" console | tr -d '"')
    rmdir "$empty" 2>/dev/null || true
    [[ "$gpu_ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || die "could not compute the GPU's private IP from $(cfg_get subnet_cidr)"
    if [ -e "$pki/ca.key" ]; then
      note "  reusing the certificate authority in .lab/pki (move it aside to issue a new one)"
    else
      "$ROOT/scripts/gen-certs.sh" "$pki" "$gpu_ip" >/dev/null
      say "  generated a private CA and certificates for GPU address $gpu_ip in .lab/pki"
    fi
    put_parameter "$prefix/shared/ca-cert" String <"$pki/ca.crt"
    put_parameter "$prefix/gpu/server-cert" SecureString <"$pki/gpu-server.crt"
    put_parameter "$prefix/gpu/server-key" SecureString <"$pki/gpu-server.key"
    put_parameter "$prefix/worker/control-client-cert" SecureString <"$pki/control-client.crt"
    put_parameter "$prefix/worker/control-client-key" SecureString <"$pki/control-client.key"
    put_parameter "$prefix/worker/gateway-client-cert" SecureString <"$pki/gateway-client.crt"
    put_parameter "$prefix/worker/gateway-client-key" SecureString <"$pki/gateway-client.key"
    note "  The CA private key stays in .lab/pki/ca.key on this machine and is never uploaded. Back it up or"
    note "  delete it; without it you rotate by issuing a whole new set."
  fi
}

say "${BOLD}AI research lab setup${RESET}"
note "Answers are saved in .lab/config.env. Press Enter to accept the value in [brackets]."
if [ "$ONLY_STAGE" = capacity ]; then
  stage_capacity
else
  for stage in $STAGES; do
    if [ -n "$ONLY_STAGE" ] && [ "$stage" != "$ONLY_STAGE" ]; then continue; fi
    "stage_$stage"
  done
fi

heading "Configuration files"
write_tfvars

heading "Next steps"
cat <<EOF
  make doctor        check local tools
  make test          run the local test suites (never touches AWS)
  make preflight     read-only check of account, quotas, capacity offerings and AMIs
  make release       build and upload the release bundle (writes release.auto.tfvars.json)
  make plan          review exactly what Terraform would create
  make apply         create the lab (asks for confirmation; this is when costs start)

Nothing has been deployed yet. See docs/deploy.md for the full walkthrough.
EOF
