variable "name" {
  type = string
}

variable "environment" {
  type = string
}

variable "region" {
  type = string
}

variable "account_id" {
  type = string
}

variable "parameter_prefix" {
  description = "SSM Parameter Store prefix, e.g. /ai-research-lab/lab."
  type        = string
}

variable "release_bucket" {
  type = string
}

variable "backup_bucket" {
  type = string
}

variable "kms_key_arn" {
  type    = string
  default = null
}
