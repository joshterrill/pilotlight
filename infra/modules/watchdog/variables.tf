variable "name" {
  type = string
}

variable "gpu_instance_id" {
  type = string
}

variable "session_cap_hours" {
  type = number
}

variable "alert_emails" {
  type = list(string)
}
