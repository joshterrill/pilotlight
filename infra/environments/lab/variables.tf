# ./init.sh parses the defaults out of this file: keep every scalar `default = ...` on a single line.

variable "project" {
  description = "Project name; prefixes every resource and is the Project tag."
  type        = string
  default     = "ai-research-lab"
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,30}$", var.project))
    error_message = "project must be 3-31 lowercase letters, digits or hyphens, starting with a letter."
  }
}

variable "environment" {
  description = "Environment name (Environment tag, parameter path, resource names)."
  type        = string
  default     = "lab"
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,15}$", var.environment))
    error_message = "environment must be 2-16 lowercase letters, digits or hyphens."
  }
}

variable "environment_class" {
  description = "production enforces the 900 s GPU idle cutoff; test allows a shorter one for lifecycle testing."
  type        = string
  default     = "production"
  validation {
    condition     = contains(["production", "test"], var.environment_class)
    error_message = "environment_class must be production or test."
  }
}

variable "owner" {
  description = "Owner tag: who is responsible for (and pays for) these resources."
  type        = string
  validation {
    condition     = length(trimspace(var.owner)) > 0 && length(var.owner) <= 128
    error_message = "owner must be set."
  }
}

variable "aws_region" {
  description = "AWS region for everything."
  type        = string
  default     = "us-west-2"
  validation {
    condition     = can(regex("^[a-z]{2}(-[a-z]+)+-[0-9]$", var.aws_region))
    error_message = "aws_region must look like us-west-2."
  }
}

variable "availability_zone" {
  description = "The single AZ for both instances and their volumes. It must offer both instance types; `make preflight` finds one."
  type        = string
  validation {
    condition     = startswith(var.availability_zone, var.aws_region) && can(regex("[a-z]$", var.availability_zone))
    error_message = "availability_zone must be a zone of aws_region, e.g. us-west-2b."
  }
}

variable "deploy_role_arn" {
  description = "Optional role for Terraform to assume (the deployer role from infra/bootstrap). null uses your current credentials."
  type        = string
  default     = null
}

variable "worker_instance_type" {
  description = "Always-available CPU worker (OpenCode, dashboard, gateway)."
  type        = string
  default     = "r8i-flex.large"
  validation {
    condition     = can(regex("^[a-z0-9-]+\\.[a-z0-9]+$", var.worker_instance_type))
    error_message = "worker_instance_type must be an EC2 instance type such as r8i-flex.large."
  }
}

variable "gpu_instance_type" {
  description = "On-demand GPU inference host."
  type        = string
  default     = "g7e.8xlarge"
  validation {
    condition     = can(regex("^[a-z0-9-]+\\.[a-z0-9]+$", var.gpu_instance_type))
    error_message = "gpu_instance_type must be an EC2 instance type such as g7e.8xlarge."
  }
}

variable "gpu_purchase_mode" {
  description = "How the GPU is purchased. Only on-demand is implemented: the stop/start lifecycle depends on it."
  type        = string
  default     = "on-demand"
  validation {
    condition     = var.gpu_purchase_mode == "on-demand"
    error_message = "Only on-demand is supported. Spot stop/start and interruption handling are not implemented; see docs/costs.md."
  }
}

variable "worker_ami_id" {
  description = "Pinned Ubuntu 24.04 LTS x86-64 AMI for the worker (from `make preflight`)."
  type        = string
  validation {
    condition     = can(regex("^ami-[0-9a-f]{8,17}$", var.worker_ami_id))
    error_message = "worker_ami_id must be an AMI ID."
  }
}

variable "gpu_ami_id" {
  description = "Pinned Ubuntu Deep Learning Base GPU AMI with a Blackwell-capable NVIDIA driver (from `make preflight`)."
  type        = string
  validation {
    condition     = can(regex("^ami-[0-9a-f]{8,17}$", var.gpu_ami_id))
    error_message = "gpu_ami_id must be an AMI ID."
  }
}

variable "worker_root_gib" {
  description = "Worker root volume (disposable), GiB."
  type        = number
  default     = 30
  validation {
    condition     = var.worker_root_gib >= 20 && var.worker_root_gib <= 500
    error_message = "worker_root_gib must be 20-500."
  }
}

variable "worker_data_gib" {
  description = "Worker persistent data volume mounted at /srv/lab, GiB."
  type        = number
  default     = 250
  validation {
    condition     = var.worker_data_gib >= 50 && var.worker_data_gib <= 16384
    error_message = "worker_data_gib must be 50-16384."
  }
}

variable "gpu_root_gib" {
  description = "GPU root volume (disposable), GiB."
  type        = number
  default     = 100
  validation {
    condition     = var.gpu_root_gib >= 75 && var.gpu_root_gib <= 1000
    error_message = "gpu_root_gib must be 75-1000."
  }
}

variable "gpu_model_gib" {
  description = "GPU persistent model volume mounted at /srv/models, GiB."
  type        = number
  default     = 1024
  validation {
    condition     = var.gpu_model_gib >= 200 && var.gpu_model_gib <= 16384
    error_message = "gpu_model_gib must be 200-16384."
  }
}

variable "gpu_model_iops" {
  description = "Provisioned gp3 IOPS for the model volume (3000 is free baseline; more costs extra)."
  type        = number
  default     = 6000
  validation {
    condition     = var.gpu_model_iops >= 3000 && var.gpu_model_iops <= 16000
    error_message = "gpu_model_iops must be 3000-16000."
  }
}

variable "gpu_model_throughput_mibps" {
  description = "Provisioned gp3 throughput for the model volume, MiB/s (125 is free baseline; more costs extra)."
  type        = number
  default     = 500
  validation {
    condition     = var.gpu_model_throughput_mibps >= 125 && var.gpu_model_throughput_mibps <= 1000
    error_message = "gpu_model_throughput_mibps must be 125-1000."
  }
}

variable "kms_key_arn" {
  description = "Customer-managed KMS key for EBS volumes. null uses the AWS-managed EBS key."
  type        = string
  default     = null
}

variable "gpu_idle_seconds" {
  description = "Seconds without qualifying work before the GPU stops itself."
  type        = number
  default     = 900
  validation {
    condition     = var.gpu_idle_seconds >= 60 && var.gpu_idle_seconds <= 3600
    error_message = "gpu_idle_seconds must be 60-3600; the idle shutdown cannot be disabled."
  }
  validation {
    condition     = var.gpu_idle_seconds == 900 || var.environment_class == "test" || var.approve_nonstandard_idle
    error_message = "Production requires gpu_idle_seconds = 900. Use environment_class = \"test\", or set approve_nonstandard_idle = true as an explicit, reviewed decision."
  }
}

variable "approve_nonstandard_idle" {
  description = "Explicit operator approval for an idle cutoff other than 900 s in a production environment."
  type        = bool
  default     = false
}

variable "gpu_boot_timeout_seconds" {
  description = "How long the worker waits for a started GPU to become ready before failing the wake."
  type        = number
  default     = 1200
  validation {
    condition     = var.gpu_boot_timeout_seconds >= 120 && var.gpu_boot_timeout_seconds <= 7200
    error_message = "gpu_boot_timeout_seconds must be 120-7200."
  }
}

variable "gpu_model_load_timeout_seconds" {
  description = "Bound on a model load."
  type        = number
  default     = 1200
  validation {
    condition     = var.gpu_model_load_timeout_seconds >= 120 && var.gpu_model_load_timeout_seconds <= 7200
    error_message = "gpu_model_load_timeout_seconds must be 120-7200."
  }
}

variable "gpu_download_timeout_seconds" {
  description = "Overall bound on one model download."
  type        = number
  default     = 43200
  validation {
    condition     = var.gpu_download_timeout_seconds >= 600 && var.gpu_download_timeout_seconds <= 86400
    error_message = "gpu_download_timeout_seconds must be 600-86400."
  }
}

variable "wake_queue_cap" {
  description = "Maximum inference requests buffered on the worker while the GPU wakes."
  type        = number
  default     = 8
  validation {
    condition     = var.wake_queue_cap >= 1 && var.wake_queue_cap <= 64
    error_message = "wake_queue_cap must be 1-64."
  }
}

variable "per_user_concurrency" {
  description = "Concurrent inference requests per workspace."
  type        = number
  default     = 1
  validation {
    condition     = var.per_user_concurrency >= 1 && var.per_user_concurrency <= 8
    error_message = "per_user_concurrency must be 1-8."
  }
}

variable "vpc_cidr" {
  description = "VPC CIDR."
  type        = string
  default     = "10.42.0.0/16"
  validation {
    condition     = can(cidrhost(var.vpc_cidr, 0))
    error_message = "vpc_cidr must be a valid IPv4 CIDR."
  }
}

variable "subnet_cidr" {
  description = "The lab subnet (both instances)."
  type        = string
  default     = "10.42.10.0/24"
  validation {
    condition     = can(cidrhost(var.subnet_cidr, 0))
    error_message = "subnet_cidr must be a valid IPv4 CIDR."
  }
}

variable "nat_subnet_cidr" {
  description = "Subnet for the NAT gateway; used only when network_mode = private_nat."
  type        = string
  default     = "10.42.20.0/24"
  validation {
    condition     = can(cidrhost(var.nat_subnet_cidr, 0))
    error_message = "nat_subnet_cidr must be a valid IPv4 CIDR."
  }
}

variable "network_mode" {
  description = "public: instances have a public IPv4 for outbound only, no NAT gateway. private_nat: no public IPs, egress through a NAT gateway (extra cost)."
  type        = string
  default     = "public"
  validation {
    condition     = contains(["public", "private_nat"], var.network_mode)
    error_message = "network_mode must be public or private_nat."
  }
}

variable "allow_http_egress" {
  description = "Allow outbound port 80 (Ubuntu apt mirrors). Packages are signature-verified either way."
  type        = bool
  default     = true
}

variable "worker_host_number" {
  description = "Host number of the worker within subnet_cidr (its private IP is fixed)."
  type        = number
  default     = 10
  validation {
    condition     = var.worker_host_number >= 4 && var.worker_host_number <= 250
    error_message = "worker_host_number must be 4-250."
  }
}

variable "gpu_host_number" {
  description = "Host number of the GPU within subnet_cidr. mTLS certificates are issued for this address."
  type        = number
  default     = 20
  validation {
    condition     = var.gpu_host_number >= 4 && var.gpu_host_number <= 250 && var.gpu_host_number != var.worker_host_number
    error_message = "gpu_host_number must be 4-250 and differ from worker_host_number."
  }
}

variable "gpu_api_port" {
  description = "Private port of the GPU supervisor's mTLS API."
  type        = number
  default     = 9443
}

variable "access_mode" {
  description = "How the operator reaches the dashboard. private: nothing is published; use an SSM port-forward or your own VPN/proxy. public: https://<dashboard_domain> on the internet, behind the generated password. vpn: Tailscale, tailnet only."
  type        = string
  default     = "private"
  validation {
    condition     = contains(["private", "public", "vpn"], var.access_mode)
    error_message = "access_mode must be private, public or vpn."
  }
  validation {
    condition     = var.access_mode != "public" || (var.dashboard_domain != "" && var.network_mode == "public")
    error_message = "access_mode = public needs dashboard_domain, and network_mode = public so the worker has a public address."
  }
  validation {
    condition     = var.access_mode != "vpn" || (length(var.operator_logins) > 0 && var.tailnet_domain != "")
    error_message = "access_mode = vpn needs operator_logins and tailnet_domain."
  }
}

variable "dashboard_domain" {
  description = "public: the domain the dashboard is served at; you must control its DNS. private: optional host name of an HTTPS proxy you run yourself. Unused for vpn."
  type        = string
  default     = ""
  validation {
    condition     = var.dashboard_domain == "" || can(regex("^[a-z0-9][a-z0-9.-]+\\.[a-z]{2,}$", var.dashboard_domain))
    error_message = "dashboard_domain must be a DNS name such as lab.example.com."
  }
}

variable "route53_zone_id" {
  description = "public only, optional: Route 53 hosted zone that contains dashboard_domain. When set, Terraform creates the A record; otherwise add it yourself from the dashboard_public_ip output."
  type        = string
  default     = ""
  validation {
    condition     = var.route53_zone_id == "" || can(regex("^Z[A-Z0-9]{1,40}$", var.route53_zone_id))
    error_message = "route53_zone_id must be a hosted zone ID such as Z0123456789ABCDEFGHIJ."
  }
}

variable "operator_logins" {
  description = "vpn only: Tailscale login names allowed to use the dashboard (usually one). Tailnet membership alone is not enough."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for login in var.operator_logins : can(regex("^[^@\\s,]+@[^@\\s,]+$", login))])
    error_message = "operator_logins must be logins such as you@example.com."
  }
}

variable "tailnet_hostname" {
  description = "vpn only: Tailscale machine name for the worker."
  type        = string
  default     = "lab-worker"
  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{0,62}$", var.tailnet_hostname))
    error_message = "tailnet_hostname must be a DNS label."
  }
}

variable "tailnet_domain" {
  description = "vpn only: your tailnet's MagicDNS domain, e.g. tail1234.ts.net. The dashboard origin is https://<tailnet_hostname>.<tailnet_domain>."
  type        = string
  default     = ""
  validation {
    condition     = var.tailnet_domain == "" || can(regex("^[a-z0-9][a-z0-9.-]+\\.[a-z]{2,}$", var.tailnet_domain))
    error_message = "tailnet_domain must be a DNS name such as tail1234.ts.net."
  }
}

variable "release_bucket" {
  description = "Release artifact bucket (output of infra/bootstrap)."
  type        = string
}

variable "backup_bucket" {
  description = "Backup bucket (output of infra/bootstrap)."
  type        = string
}

variable "release_key" {
  description = "S3 key of the release bundle to run. Content-addressed: it contains release_sha256."
  type        = string
  validation {
    condition     = startswith(var.release_key, "releases/") && strcontains(var.release_key, var.release_sha256)
    error_message = "release_key must be releases/<sha256>/..., matching release_sha256 (written by `make release`)."
  }
}

variable "release_sha256" {
  description = "SHA-256 of the release bundle. Hosts refuse to install anything else."
  type        = string
  validation {
    condition     = can(regex("^[0-9a-f]{64}$", var.release_sha256))
    error_message = "release_sha256 must be 64 lowercase hex characters."
  }
}

variable "release_version" {
  description = "Human-readable release label (e.g. git describe)."
  type        = string
  default     = "unversioned"
}

variable "parameter_prefix" {
  description = "SSM Parameter Store prefix for this lab's configuration and secrets. null means /<project>/<environment>."
  type        = string
  default     = null
  validation {
    condition     = var.parameter_prefix == null || can(regex("^(/[A-Za-z0-9_.-]+)+$", var.parameter_prefix))
    error_message = "parameter_prefix must look like /name/name."
  }
}

variable "enable_search" {
  description = "Run a local SearXNG instance on the worker for agent web search."
  type        = bool
  default     = true
}

variable "enable_qdrant" {
  description = "Run Qdrant on the worker for embedding retrieval. Off: research memory uses SQLite FTS5 only."
  type        = bool
  default     = false
}

variable "enable_watchdog" {
  description = "Deploy the AWS-side watchdog that alerts when the GPU runs past gpu_session_cap_hours."
  type        = bool
  default     = false
}

variable "gpu_session_cap_hours" {
  description = "A GPU session longer than this raises an alert (dashboard always; AWS-side if enable_watchdog)."
  type        = number
  default     = 12
  validation {
    condition     = var.gpu_session_cap_hours >= 1 && var.gpu_session_cap_hours <= 168
    error_message = "gpu_session_cap_hours must be 1-168."
  }
}

variable "monthly_budget_usd" {
  description = "Optional AWS Budgets alarm amount. null creates no budget. (The in-lab GPU hard limit is set in the dashboard.)"
  type        = number
  default     = null
  validation {
    condition     = var.monthly_budget_usd == null || try(var.monthly_budget_usd > 0, false)
    error_message = "monthly_budget_usd must be positive."
  }
}

variable "budget_threshold_percents" {
  description = "AWS Budgets alert thresholds, percent of monthly_budget_usd."
  type        = list(number)
  default     = [50, 80, 100]
}

variable "budget_filter_by_project_tag" {
  description = "Limit the AWS budget to Project-tagged resources (requires activating the Project cost allocation tag)."
  type        = bool
  default     = false
}

variable "alert_emails" {
  description = "Recipients for AWS-side alerts (budget, watchdog)."
  type        = list(string)
  default     = []
}
