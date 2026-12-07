variable "name" {
  type = string
}

variable "availability_zone" {
  type = string
}

variable "worker_data_gib" {
  type = number
}

variable "gpu_model_gib" {
  type = number
}

variable "gpu_model_iops" {
  type = number
}

variable "gpu_model_throughput_mibps" {
  type = number
}

variable "worker_instance_id" {
  type = string
}

variable "gpu_instance_id" {
  type = string
}

variable "kms_key_arn" {
  type    = string
  default = null
}
