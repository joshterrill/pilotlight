variable "name" {
  description = "Resource name prefix (project-environment)."
  type        = string
}

variable "vpc_cidr" {
  type = string
}

variable "subnet_cidr" {
  type = string
}

variable "nat_subnet_cidr" {
  description = "Public subnet for the NAT gateway; used only in private_nat mode."
  type        = string
}

variable "availability_zone" {
  type = string
}

variable "network_mode" {
  type = string
}

variable "access_mode" {
  type = string
}

variable "allow_http_egress" {
  type = bool
}

variable "gpu_api_port" {
  type = number
}
