variable "project" {
  description = "Project name (must match the lab environment)."
  type        = string
  default     = "ai-research-lab"
}

variable "environment" {
  description = "Environment name (must match the lab environment)."
  type        = string
  default     = "lab"
}

variable "owner" {
  description = "Owner tag."
  type        = string
}

variable "aws_region" {
  description = "AWS region."
  type        = string
  default     = "us-west-2"
}

variable "backup_retention_days" {
  description = "Days to keep worker backups in S3."
  type        = number
  default     = 30
  validation {
    condition     = var.backup_retention_days >= 1 && var.backup_retention_days <= 3650
    error_message = "backup_retention_days must be 1-3650."
  }
}

variable "deployer_principal_arns" {
  description = "IAM principals allowed to assume the scoped deployer role. Empty creates no role (you deploy with your own credentials)."
  type        = list(string)
  default     = []
}

variable "dashboard_zone_id" {
  description = "Only with a deployer role, access_mode = public and route53_zone_id set in the lab environment: the same hosted zone ID, so the role may manage that one DNS record."
  type        = string
  default     = ""
  validation {
    condition     = var.dashboard_zone_id == "" || can(regex("^Z[A-Z0-9]{1,40}$", var.dashboard_zone_id))
    error_message = "dashboard_zone_id must be a hosted zone ID such as Z0123456789ABCDEFGHIJ."
  }
}
