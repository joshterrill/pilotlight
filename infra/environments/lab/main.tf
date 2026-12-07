provider "aws" {
  region = var.aws_region

  dynamic "assume_role" {
    for_each = var.deploy_role_arn == null ? [] : [var.deploy_role_arn]
    content {
      role_arn = assume_role.value
    }
  }

  default_tags {
    tags = local.tags
  }
}

data "aws_caller_identity" "current" {}

locals {
  name             = "${var.project}-${var.environment}"
  parameter_prefix = coalesce(var.parameter_prefix, "/${var.project}/${var.environment}")
  tags = {
    Project     = var.project
    Environment = var.environment
    ManagedBy   = "Terraform"
    Owner       = var.owner
  }
  worker_private_ip = cidrhost(var.subnet_cidr, var.worker_host_number)
  gpu_private_ip    = cidrhost(var.subnet_cidr, var.gpu_host_number)
  dashboard_host    = var.access_mode == "vpn" ? "${var.tailnet_hostname}.${var.tailnet_domain}" : var.dashboard_domain
  dashboard_origin  = local.dashboard_host == "" ? "" : "https://${local.dashboard_host}"

  # Deliberately release- and setting-independent: any change to user data restarts or replaces the instance,
  # so everything that can change is read from Parameter Store at boot instead.
  cloud_init = {
    for role in ["worker", "gpu"] : role => templatefile("${path.module}/../../../cloud-init/${role}.yaml.tftpl", {
      region           = var.aws_region
      parameter_prefix = local.parameter_prefix
      role             = role
      bootstrap_script = file("${path.module}/../../../cloud-init/lab-bootstrap.sh")
    })
  }
}

module "network" {
  source            = "../../modules/network"
  name              = local.name
  vpc_cidr          = var.vpc_cidr
  subnet_cidr       = var.subnet_cidr
  nat_subnet_cidr   = var.nat_subnet_cidr
  availability_zone = var.availability_zone
  network_mode      = var.network_mode
  access_mode       = var.access_mode
  allow_http_egress = var.allow_http_egress
  gpu_api_port      = var.gpu_api_port
}

module "iam" {
  source           = "../../modules/iam"
  name             = local.name
  environment      = var.environment
  region           = var.aws_region
  account_id       = data.aws_caller_identity.current.account_id
  parameter_prefix = local.parameter_prefix
  release_bucket   = var.release_bucket
  backup_bucket    = var.backup_bucket
  kms_key_arn      = var.kms_key_arn
}

module "worker" {
  source              = "../../modules/worker"
  name                = local.name
  ami_id              = var.worker_ami_id
  instance_type       = var.worker_instance_type
  subnet_id           = module.network.subnet_id
  private_ip          = local.worker_private_ip
  security_group_id   = module.network.worker_security_group_id
  instance_profile    = module.iam.worker_instance_profile
  associate_public_ip = module.network.public_ip_on_launch
  root_gib            = var.worker_root_gib
  kms_key_arn         = var.kms_key_arn
  user_data           = local.cloud_init["worker"]
}

module "gpu" {
  source              = "../../modules/gpu"
  name                = local.name
  project             = var.project
  environment         = var.environment
  ami_id              = var.gpu_ami_id
  instance_type       = var.gpu_instance_type
  subnet_id           = module.network.subnet_id
  private_ip          = local.gpu_private_ip
  security_group_id   = module.network.gpu_security_group_id
  instance_profile    = module.iam.gpu_instance_profile
  associate_public_ip = module.network.public_ip_on_launch
  root_gib            = var.gpu_root_gib
  kms_key_arn         = var.kms_key_arn
  user_data           = local.cloud_init["gpu"]
  worker_role_name    = module.iam.worker_role_name
}

module "storage" {
  source                     = "../../modules/storage"
  name                       = local.name
  availability_zone          = var.availability_zone
  worker_data_gib            = var.worker_data_gib
  gpu_model_gib              = var.gpu_model_gib
  gpu_model_iops             = var.gpu_model_iops
  gpu_model_throughput_mibps = var.gpu_model_throughput_mibps
  worker_instance_id         = module.worker.instance_id
  gpu_instance_id            = module.gpu.instance_id
  kms_key_arn                = var.kms_key_arn
}

# An Elastic IP rather than the launch-time address: that one changes on every stop/start, which would break the
# DNS record each time the worker is shut down from the dashboard.
resource "aws_eip" "dashboard" {
  count  = var.access_mode == "public" ? 1 : 0
  domain = "vpc"
  tags   = { Name = "${local.name}-dashboard" }
}

resource "aws_eip_association" "dashboard" {
  count         = var.access_mode == "public" ? 1 : 0
  allocation_id = aws_eip.dashboard[0].id
  instance_id   = module.worker.instance_id
}

resource "aws_route53_record" "dashboard" {
  count   = var.access_mode == "public" && var.route53_zone_id != "" ? 1 : 0
  zone_id = var.route53_zone_id
  name    = var.dashboard_domain
  type    = "A"
  ttl     = 300
  records = [aws_eip.dashboard[0].public_ip]
}

resource "aws_ssm_parameter" "topology" {
  name        = "${local.parameter_prefix}/shared/topology"
  description = "Instance and volume IDs. Hosts locate their data volume by ID, never by device name."
  type        = "String"
  value = jsonencode({
    region                = var.aws_region
    availability_zone     = var.availability_zone
    worker_instance_id    = module.worker.instance_id
    worker_private_ip     = local.worker_private_ip
    worker_data_volume_id = module.storage.worker_data_volume_id
    gpu_instance_id       = module.gpu.instance_id
    gpu_private_ip        = local.gpu_private_ip
    gpu_model_volume_id   = module.storage.gpu_model_volume_id
    gpu_api_port          = var.gpu_api_port
  })
}

resource "aws_ssm_parameter" "config" {
  name        = "${local.parameter_prefix}/shared/config"
  description = "Runtime configuration rendered into /etc/lab/lab.env on each host."
  type        = "String"
  value = jsonencode({
    project           = var.project
    environment       = var.environment
    gpu_purchase_mode = var.gpu_purchase_mode
    idle_seconds      = var.gpu_idle_seconds
    # Hosts ignore a non-900 value unless this flag accompanies it; the variable validation is the only way to set it.
    idle_override_approved     = var.gpu_idle_seconds != 900
    wake_deadline_seconds      = var.gpu_boot_timeout_seconds
    model_load_seconds         = var.gpu_model_load_timeout_seconds
    download_overall_seconds   = var.gpu_download_timeout_seconds
    queue_cap                  = var.wake_queue_cap
    per_user_concurrency       = var.per_user_concurrency
    access_mode                = var.access_mode
    dashboard_domain           = var.dashboard_domain
    operator_logins            = var.operator_logins
    tailnet_hostname           = var.tailnet_hostname
    allowed_origins            = compact([local.dashboard_origin])
    release_bucket             = var.release_bucket
    backup_bucket              = var.backup_bucket
    gpu_session_alert_hours    = var.gpu_session_cap_hours
    enable_search              = var.enable_search
    enable_qdrant              = var.enable_qdrant
    worker_root_gib            = var.worker_root_gib
    worker_data_gib            = var.worker_data_gib
    gpu_root_gib               = var.gpu_root_gib
    gpu_model_gib              = var.gpu_model_gib
    gpu_model_iops             = var.gpu_model_iops
    gpu_model_throughput_mibps = var.gpu_model_throughput_mibps
  })
}

resource "aws_ssm_parameter" "release" {
  name        = "${local.parameter_prefix}/shared/release"
  description = "The release bundle hosts should run, by content hash."
  type        = "String"
  value = jsonencode({
    bucket  = var.release_bucket
    key     = var.release_key
    sha256  = var.release_sha256
    version = var.release_version
  })
}

module "watchdog" {
  count             = var.enable_watchdog ? 1 : 0
  source            = "../../modules/watchdog"
  name              = local.name
  gpu_instance_id   = module.gpu.instance_id
  session_cap_hours = var.gpu_session_cap_hours
  alert_emails      = var.alert_emails
}

module "budget" {
  count                 = var.monthly_budget_usd == null ? 0 : 1
  source                = "../../modules/budget"
  name                  = local.name
  project               = var.project
  monthly_limit_usd     = var.monthly_budget_usd
  threshold_percents    = var.budget_threshold_percents
  alert_emails          = var.alert_emails
  filter_by_project_tag = var.budget_filter_by_project_tag
}

check "alert_recipients" {
  assert {
    condition     = length(var.alert_emails) > 0 || (!var.enable_watchdog && var.monthly_budget_usd == null)
    error_message = "enable_watchdog and monthly_budget_usd need at least one address in alert_emails."
  }
}
