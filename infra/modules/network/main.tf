locals {
  private = var.network_mode == "private_nat"
}

resource "aws_vpc" "this" {
  cidr_block                       = var.vpc_cidr
  enable_dns_support               = true
  enable_dns_hostnames             = true
  assign_generated_ipv6_cidr_block = false
  tags                             = { Name = "${var.name}-vpc" }
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id
  tags   = { Name = "${var.name}-igw" }
}

resource "aws_subnet" "lab" {
  vpc_id                  = aws_vpc.this.id
  cidr_block              = var.subnet_cidr
  availability_zone       = var.availability_zone
  map_public_ip_on_launch = !local.private
  tags                    = { Name = "${var.name}-lab" }
}

resource "aws_route_table" "lab" {
  vpc_id = aws_vpc.this.id
  tags   = { Name = "${var.name}-lab" }
}

resource "aws_route_table_association" "lab" {
  subnet_id      = aws_subnet.lab.id
  route_table_id = aws_route_table.lab.id
}

resource "aws_route" "internet" {
  count                  = local.private ? 0 : 1
  route_table_id         = aws_route_table.lab.id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.this.id
}

resource "aws_subnet" "nat" {
  count                   = local.private ? 1 : 0
  vpc_id                  = aws_vpc.this.id
  cidr_block              = var.nat_subnet_cidr
  availability_zone       = var.availability_zone
  map_public_ip_on_launch = false
  tags                    = { Name = "${var.name}-nat" }
}

resource "aws_route_table" "nat" {
  count  = local.private ? 1 : 0
  vpc_id = aws_vpc.this.id
  tags   = { Name = "${var.name}-nat" }
}

resource "aws_route" "nat_internet" {
  count                  = local.private ? 1 : 0
  route_table_id         = aws_route_table.nat[0].id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.this.id
}

resource "aws_route_table_association" "nat" {
  count          = local.private ? 1 : 0
  subnet_id      = aws_subnet.nat[0].id
  route_table_id = aws_route_table.nat[0].id
}

resource "aws_eip" "nat" {
  count  = local.private ? 1 : 0
  domain = "vpc"
  tags   = { Name = "${var.name}-nat" }
}

resource "aws_nat_gateway" "this" {
  count         = local.private ? 1 : 0
  allocation_id = aws_eip.nat[0].id
  subnet_id     = aws_subnet.nat[0].id
  tags          = { Name = "${var.name}-nat" }
  depends_on    = [aws_internet_gateway.this]
}

resource "aws_route" "lab_via_nat" {
  count                  = local.private ? 1 : 0
  route_table_id         = aws_route_table.lab.id
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.this[0].id
}

resource "aws_security_group" "worker" {
  name        = "${var.name}-worker"
  description = "Worker: no inbound unless access_mode is public (then 80 and 443 only)."
  vpc_id      = aws_vpc.this.id
  tags        = { Name = "${var.name}-worker", Role = "worker" }
}

resource "aws_security_group" "gpu" {
  name        = "${var.name}-gpu"
  description = "GPU: inbound 9443 from the worker only."
  vpc_id      = aws_vpc.this.id
  tags        = { Name = "${var.name}-gpu", Role = "gpu" }
}

resource "aws_vpc_security_group_ingress_rule" "gpu_from_worker" {
  security_group_id            = aws_security_group.gpu.id
  description                  = "Supervisor mTLS API from the worker"
  referenced_security_group_id = aws_security_group.worker.id
  ip_protocol                  = "tcp"
  from_port                    = var.gpu_api_port
  to_port                      = var.gpu_api_port
}

# Port 80 is needed too: Let's Encrypt validates the domain over it, and it redirects browsers to HTTPS.
resource "aws_vpc_security_group_ingress_rule" "worker_public" {
  for_each          = var.access_mode == "public" ? { https = 443, http = 80 } : {}
  security_group_id = aws_security_group.worker.id
  description       = "Dashboard ${each.key} from the internet (access_mode = public)"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = each.value
  to_port           = each.value
}

resource "aws_vpc_security_group_egress_rule" "worker_to_gpu" {
  security_group_id            = aws_security_group.worker.id
  description                  = "Supervisor mTLS API on the GPU"
  referenced_security_group_id = aws_security_group.gpu.id
  ip_protocol                  = "tcp"
  from_port                    = var.gpu_api_port
  to_port                      = var.gpu_api_port
}

locals {
  # Port 80 is for Ubuntu's apt mirrors (packages are signature-verified). DNS and NTP need no rule: the VPC
  # resolver and time service are not filtered by security groups.
  web_ports = var.allow_http_egress ? { https = 443, http = 80 } : { https = 443 }
}

resource "aws_vpc_security_group_egress_rule" "worker_web" {
  for_each          = local.web_ports
  security_group_id = aws_security_group.worker.id
  description       = "Outbound ${each.key}"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = each.value
  to_port           = each.value
}

resource "aws_vpc_security_group_egress_rule" "gpu_web" {
  for_each          = local.web_ports
  security_group_id = aws_security_group.gpu.id
  description       = "Outbound ${each.key}"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = each.value
  to_port           = each.value
}

resource "aws_vpc_security_group_egress_rule" "worker_tailscale" {
  for_each          = var.access_mode == "vpn" ? { wireguard = 41641, stun = 3478 } : {}
  security_group_id = aws_security_group.worker.id
  description       = "Tailscale ${each.key} (direct connections; falls back to HTTPS relays without it)"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "udp"
  from_port         = each.value
  to_port           = each.value
}
