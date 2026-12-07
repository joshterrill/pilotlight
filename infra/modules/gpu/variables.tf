variable "name" {
  type = string
}

variable "ami_id" {
  type = string
}

variable "instance_type" {
  type = string
}

variable "subnet_id" {
  type = string
}

variable "private_ip" {
  description = "Fixed private address: mTLS certificates and host firewalls are pinned to it."
  type        = string
}

variable "security_group_id" {
  type = string
}

variable "instance_profile" {
  type = string
}

variable "associate_public_ip" {
  type = bool
}

variable "root_gib" {
  type = number
}

variable "kms_key_arn" {
  type    = string
  default = null
}

variable "user_data" {
  description = "Rendered cloud-init. Contains no secrets and no values that change between releases."
  type        = string
}

variable "worker_role_name" {
  description = "Role that receives start/stop permission for exactly this instance."
  type        = string
}

variable "project" {
  type = string
}

variable "environment" {
  type = string
}
