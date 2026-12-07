variable "release_bucket_name" {
  type = string
}

variable "backup_bucket_name" {
  type = string
}

variable "backup_retention_days" {
  type = number
}

variable "kms_key_arn" {
  description = "Customer-managed KMS key; null uses S3-managed encryption."
  type        = string
  default     = null
}
