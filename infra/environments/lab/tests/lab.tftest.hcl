mock_provider "aws" {}
mock_provider "archive" {}

variables {
  owner             = "operator@example.com"
  availability_zone = "us-west-2b"
  worker_ami_id     = "ami-0123456789abcdef0"
  gpu_ami_id        = "ami-0fedcba9876543210"
  release_bucket    = "ai-research-lab-lab-releases-123456789012"
  backup_bucket     = "ai-research-lab-lab-backups-123456789012"
  release_sha256    = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  release_key       = "releases/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/lab-release.tar.gz"
}

run "defaults" {
  command = plan

  assert {
    condition     = output.worker_private_ip == "10.42.10.10" && output.gpu_private_ip == "10.42.10.20"
    error_message = "Private IPs must be fixed inside the lab subnet."
  }
  assert {
    condition     = output.fixed_cost_inputs.worker_instance_type == "r8i-flex.large" && output.fixed_cost_inputs.gp3_gib_total == 30 + 250 + 100 + 1024
    error_message = "Instance and storage defaults must match the specification."
  }
  assert {
    condition     = output.fixed_cost_inputs.gp3_extra_iops == 3000 && output.fixed_cost_inputs.gp3_extra_throughput_mibps == 375
    error_message = "Model volume performance defaults (6000 IOPS, 500 MiB/s) must match the specification."
  }
  assert {
    condition     = length(module.watchdog) == 0 && length(module.budget) == 0
    error_message = "Optional paid extras must be off by default."
  }
  assert {
    condition     = jsondecode(aws_ssm_parameter.config.value).idle_seconds == 900 && jsondecode(aws_ssm_parameter.config.value).idle_override_approved == false
    error_message = "Hosts must be told 900 seconds with no override."
  }
  assert {
    condition     = aws_ssm_parameter.topology.type == "String" && aws_ssm_parameter.release.type == "String" && aws_ssm_parameter.config.type == "String"
    error_message = "Terraform must manage only non-secret parameters."
  }
  assert {
    condition = alltrue([for role in ["worker", "gpu"] :
      !strcontains(local.cloud_init[role], var.release_sha256) && !strcontains(local.cloud_init[role], var.release_bucket)
    ])
    error_message = "User data must not contain the release, so changing it never touches the instances."
  }
  assert {
    condition     = output.access_mode == "private" && output.dashboard_url == ""
    error_message = "The default access mode is private: nothing is published, so there is no dashboard URL."
  }
  assert {
    condition     = length(aws_eip.dashboard) == 0 && length(aws_eip_association.dashboard) == 0 && length(aws_route53_record.dashboard) == 0
    error_message = "Private access must not allocate a public address or a DNS record."
  }
  assert {
    condition     = jsondecode(aws_ssm_parameter.config.value).access_mode == "private" && length(jsondecode(aws_ssm_parameter.config.value).allowed_origins) == 0
    error_message = "Hosts must be told the access mode; private access has no browser origin besides the local port-forward."
  }
}

run "private_access_accepts_the_origin_of_your_own_proxy" {
  command = plan
  variables {
    dashboard_domain = "lab.internal.example"
  }
  assert {
    condition     = jsondecode(aws_ssm_parameter.config.value).allowed_origins == ["https://lab.internal.example"] && output.dashboard_url == "https://lab.internal.example"
    error_message = "A proxy you run yourself must be an accepted origin."
  }
  assert {
    condition     = length(aws_eip.dashboard) == 0 && length(aws_route53_record.dashboard) == 0
    error_message = "Private access must still publish nothing."
  }
}

run "vpn_access_uses_the_tailnet_name" {
  command = plan
  variables {
    access_mode     = "vpn"
    operator_logins = ["operator@example.com"]
    tailnet_domain  = "tail1234.ts.net"
  }
  assert {
    condition     = output.dashboard_url == "https://lab-worker.tail1234.ts.net"
    error_message = "With vpn access the dashboard origin must be the worker's tailnet name."
  }
  assert {
    condition     = jsondecode(aws_ssm_parameter.config.value).access_mode == "vpn" && jsondecode(aws_ssm_parameter.config.value).operator_logins == ["operator@example.com"] && jsondecode(aws_ssm_parameter.config.value).allowed_origins == ["https://lab-worker.tail1234.ts.net"]
    error_message = "Hosts must receive the tailnet operator allowlist and origin."
  }
  assert {
    condition     = length(aws_eip.dashboard) == 0 && length(aws_route53_record.dashboard) == 0
    error_message = "vpn access must not allocate a public address."
  }
  assert {
    condition     = alltrue([for role in ["worker", "gpu"] : !strcontains(local.cloud_init[role], var.operator_logins[0])])
    error_message = "User data must not contain operator settings, so changing them never touches the instances."
  }
}

run "vpn_access_needs_an_operator_login" {
  command = plan
  variables {
    access_mode    = "vpn"
    tailnet_domain = "tail1234.ts.net"
  }
  expect_failures = [var.access_mode]
}

run "vpn_access_needs_a_tailnet_domain" {
  command = plan
  variables {
    access_mode     = "vpn"
    operator_logins = ["operator@example.com"]
  }
  expect_failures = [var.access_mode]
}

run "public_access_serves_the_dashboard_at_your_domain" {
  command = plan
  variables {
    access_mode      = "public"
    dashboard_domain = "lab.example.com"
  }
  assert {
    condition     = output.dashboard_url == "https://lab.example.com"
    error_message = "With public access the dashboard origin must be the operator's domain."
  }
  assert {
    condition     = length(aws_eip.dashboard) == 1 && length(aws_eip_association.dashboard) == 1
    error_message = "Public access needs an address that survives a worker stop/start."
  }
  assert {
    condition     = length(aws_route53_record.dashboard) == 0
    error_message = "Without a hosted zone the operator adds the DNS record; Terraform must not."
  }
  assert {
    condition     = jsondecode(aws_ssm_parameter.config.value).access_mode == "public" && jsondecode(aws_ssm_parameter.config.value).dashboard_domain == "lab.example.com" && jsondecode(aws_ssm_parameter.config.value).allowed_origins == ["https://lab.example.com"]
    error_message = "Hosts must receive the public domain and accept only that origin."
  }
}

run "public_access_can_manage_the_dns_record" {
  command = plan
  variables {
    access_mode      = "public"
    dashboard_domain = "lab.example.com"
    route53_zone_id  = "Z0123456789ABCDEFGHIJ"
  }
  assert {
    condition     = length(aws_route53_record.dashboard) == 1 && aws_route53_record.dashboard[0].type == "A" && aws_route53_record.dashboard[0].name == "lab.example.com" && aws_route53_record.dashboard[0].zone_id == "Z0123456789ABCDEFGHIJ"
    error_message = "Given a hosted zone, Terraform must create the A record for the dashboard domain."
  }
}

run "public_access_needs_a_domain" {
  command = plan
  variables {
    access_mode = "public"
  }
  expect_failures = [var.access_mode]
}

run "public_access_needs_a_public_address" {
  command = plan
  variables {
    access_mode      = "public"
    dashboard_domain = "lab.example.com"
    network_mode     = "private_nat"
  }
  expect_failures = [var.access_mode]
}

run "access_mode_must_be_one_of_the_three" {
  command = plan
  variables {
    access_mode = "open"
  }
  expect_failures = [var.access_mode]
}

run "gpu_instance_is_stop_only_and_locked_down" {
  command = apply # against the mock provider: the policy names the instance ARN, known only after "apply"
  module {
    source = "../../modules/gpu"
  }
  variables {
    name                = "ai-research-lab-lab"
    project             = "ai-research-lab"
    environment         = "lab"
    ami_id              = "ami-0fedcba9876543210"
    instance_type       = "g7e.8xlarge"
    subnet_id           = "subnet-0123456789abcdef0"
    private_ip          = "10.42.10.20"
    security_group_id   = "sg-0123456789abcdef0"
    instance_profile    = "ai-research-lab-lab-gpu"
    associate_public_ip = true
    root_gib            = 100
    user_data           = "#cloud-config"
    worker_role_name    = "ai-research-lab-lab-worker"
  }
  assert {
    condition     = aws_instance.this.instance_initiated_shutdown_behavior == "stop" && aws_instance.this.disable_api_termination
    error_message = "The idle guard's poweroff must stop the GPU, never terminate it."
  }
  assert {
    condition     = aws_instance.this.metadata_options[0].http_tokens == "required" && aws_instance.this.metadata_options[0].http_put_response_hop_limit == 1 && aws_instance.this.metadata_options[0].http_protocol_ipv6 == "disabled"
    error_message = "IMDSv2 is required, hop limit 1, no IPv6 endpoint."
  }
  assert {
    condition     = aws_instance.this.root_block_device[0].encrypted && aws_instance.this.root_block_device[0].volume_size == 100
    error_message = "Root volume must be encrypted and sized as configured."
  }
  assert {
    condition     = length(aws_instance.this.ebs_block_device) == 0
    error_message = "Model data must not live on an instance-embedded volume."
  }
  assert {
    condition     = jsondecode(aws_iam_role_policy.worker_gpu_lifecycle.policy).Statement[0].Action == ["ec2:StartInstances", "ec2:StopInstances"]
    error_message = "The worker may only start and stop the GPU."
  }
  assert {
    condition     = jsondecode(aws_iam_role_policy.worker_gpu_lifecycle.policy).Statement[0].Condition.StringEquals["aws:ResourceTag/Role"] == "gpu"
    error_message = "Start/stop must be conditioned on the GPU's tags."
  }
}

run "worker_instance_is_stop_only_and_locked_down" {
  command = plan
  module {
    source = "../../modules/worker"
  }
  variables {
    name                = "ai-research-lab-lab"
    ami_id              = "ami-0123456789abcdef0"
    instance_type       = "r8i-flex.large"
    subnet_id           = "subnet-0123456789abcdef0"
    private_ip          = "10.42.10.10"
    security_group_id   = "sg-0123456789abcdef0"
    instance_profile    = "ai-research-lab-lab-worker"
    associate_public_ip = true
    root_gib            = 30
    user_data           = "#cloud-config"
  }
  assert {
    condition     = aws_instance.this.instance_initiated_shutdown_behavior == "stop" && aws_instance.this.disable_api_termination
    error_message = "The dashboard's worker shutdown must stop the instance, never terminate it."
  }
  assert {
    condition     = aws_instance.this.metadata_options[0].http_tokens == "required" && aws_instance.this.metadata_options[0].http_put_response_hop_limit == 1
    error_message = "IMDSv2 is required with hop limit 1."
  }
  assert {
    condition     = aws_instance.this.root_block_device[0].encrypted
    error_message = "Root volume must be encrypted."
  }
}

run "data_volumes_are_independent_and_encrypted" {
  command = plan
  module {
    source = "../../modules/storage"
  }
  variables {
    name                       = "ai-research-lab-lab"
    availability_zone          = "us-west-2b"
    worker_data_gib            = 250
    gpu_model_gib              = 1024
    gpu_model_iops             = 6000
    gpu_model_throughput_mibps = 500
    worker_instance_id         = "i-0123456789abcdef0"
    gpu_instance_id            = "i-0fedcba9876543210"
  }
  assert {
    condition     = aws_ebs_volume.worker_data.encrypted && aws_ebs_volume.gpu_models.encrypted
    error_message = "Data volumes must be encrypted."
  }
  assert {
    condition     = aws_ebs_volume.gpu_models.size == 1024 && aws_ebs_volume.gpu_models.iops == 6000 && aws_ebs_volume.gpu_models.throughput == 500 && aws_ebs_volume.gpu_models.type == "gp3"
    error_message = "Model volume must be gp3 with the configured size and performance."
  }
  assert {
    condition     = aws_ebs_volume.worker_data.availability_zone == "us-west-2b" && aws_ebs_volume.gpu_models.availability_zone == "us-west-2b"
    error_message = "Volumes must be in the instances' AZ."
  }
}

run "network_has_no_inbound_from_the_internet" {
  command = plan
  module {
    source = "../../modules/network"
  }
  variables {
    name              = "ai-research-lab-lab"
    vpc_cidr          = "10.42.0.0/16"
    subnet_cidr       = "10.42.10.0/24"
    nat_subnet_cidr   = "10.42.20.0/24"
    availability_zone = "us-west-2b"
    network_mode      = "public"
    access_mode       = "private"
    allow_http_egress = true
    gpu_api_port      = 9443
  }
  assert {
    condition     = aws_vpc_security_group_ingress_rule.gpu_from_worker.from_port == 9443 && aws_vpc_security_group_ingress_rule.gpu_from_worker.cidr_ipv4 == null
    error_message = "The only inbound rule in the lab is 9443 on the GPU from the worker's security group."
  }
  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.worker_public) == 0
    error_message = "Unless access is public, the worker accepts nothing from the internet."
  }
  assert {
    condition     = length(aws_vpc_security_group_egress_rule.worker_tailscale) == 0
    error_message = "Tailscale ports are opened only for vpn access."
  }
  assert {
    condition     = length(aws_nat_gateway.this) == 0 && length(aws_eip.nat) == 0
    error_message = "The default deployment must not create a NAT gateway or Elastic IP."
  }
  assert {
    condition     = aws_vpc.this.assign_generated_ipv6_cidr_block == false
    error_message = "IPv6 is off."
  }
}

run "private_nat_mode_removes_public_addresses" {
  command = plan
  module {
    source = "../../modules/network"
  }
  variables {
    name              = "ai-research-lab-lab"
    vpc_cidr          = "10.42.0.0/16"
    subnet_cidr       = "10.42.10.0/24"
    nat_subnet_cidr   = "10.42.20.0/24"
    availability_zone = "us-west-2b"
    network_mode      = "private_nat"
    access_mode       = "private"
    allow_http_egress = false
    gpu_api_port      = 9443
  }
  assert {
    condition     = length(aws_nat_gateway.this) == 1 && aws_subnet.lab.map_public_ip_on_launch == false && output.public_ip_on_launch == false
    error_message = "private_nat must route through a NAT gateway and give instances no public IP."
  }
  assert {
    condition     = length(aws_vpc_security_group_egress_rule.gpu_web) == 1
    error_message = "With HTTP egress off, only HTTPS is allowed out."
  }
}

run "public_access_opens_only_the_web_ports_on_the_worker" {
  command = plan
  module {
    source = "../../modules/network"
  }
  variables {
    name              = "ai-research-lab-lab"
    vpc_cidr          = "10.42.0.0/16"
    subnet_cidr       = "10.42.10.0/24"
    nat_subnet_cidr   = "10.42.20.0/24"
    availability_zone = "us-west-2b"
    network_mode      = "public"
    access_mode       = "public"
    allow_http_egress = true
    gpu_api_port      = 9443
  }
  assert {
    condition     = toset([for rule in aws_vpc_security_group_ingress_rule.worker_public : rule.from_port]) == toset([80, 443])
    error_message = "Public access opens exactly ports 80 (certificate issuance, redirect) and 443 on the worker."
  }
  assert {
    condition     = alltrue([for rule in aws_vpc_security_group_ingress_rule.worker_public : rule.ip_protocol == "tcp" && rule.from_port == rule.to_port && rule.cidr_ipv4 == "0.0.0.0/0"])
    error_message = "The public rules are single TCP ports."
  }
  assert {
    condition     = aws_vpc_security_group_ingress_rule.gpu_from_worker.cidr_ipv4 == null
    error_message = "The GPU must never be reachable from the internet, whatever the access mode."
  }
}

run "vpn_access_allows_tailscale_out_and_nothing_in" {
  command = plan
  module {
    source = "../../modules/network"
  }
  variables {
    name              = "ai-research-lab-lab"
    vpc_cidr          = "10.42.0.0/16"
    subnet_cidr       = "10.42.10.0/24"
    nat_subnet_cidr   = "10.42.20.0/24"
    availability_zone = "us-west-2b"
    network_mode      = "public"
    access_mode       = "vpn"
    allow_http_egress = true
    gpu_api_port      = 9443
  }
  assert {
    condition     = length(aws_vpc_security_group_egress_rule.worker_tailscale) == 2 && length(aws_vpc_security_group_ingress_rule.worker_public) == 0
    error_message = "vpn access needs outbound WireGuard/STUN only; no inbound rule."
  }
}

run "defaults_can_be_overridden" {
  command = plan
  variables {
    project              = "my-lab"
    environment          = "dev"
    aws_region           = "us-east-1"
    availability_zone    = "us-east-1c"
    worker_instance_type = "m7i.xlarge"
    gpu_instance_type    = "g6e.4xlarge"
    worker_data_gib      = 500
    gpu_model_gib        = 2048
    subnet_cidr          = "10.42.30.0/24"
    gpu_host_number      = 50
  }
  assert {
    condition     = output.fixed_cost_inputs.worker_instance_type == "m7i.xlarge" && output.fixed_cost_inputs.gp3_gib_total == 30 + 500 + 100 + 2048
    error_message = "Instance types and storage must be overridable."
  }
  assert {
    condition     = output.gpu_private_ip == "10.42.30.50" && output.aws_region == "us-east-1"
    error_message = "Network and region must be overridable."
  }
  assert {
    condition     = aws_ssm_parameter.topology.name == "/my-lab/dev/shared/topology"
    error_message = "Names must follow project and environment."
  }
}

run "production_idle_cutoff_cannot_be_changed_casually" {
  command = plan
  variables {
    gpu_idle_seconds = 300
  }
  expect_failures = [var.gpu_idle_seconds]
}

run "idle_cutoff_cannot_be_disabled_even_with_approval" {
  command = plan
  variables {
    gpu_idle_seconds         = 0
    approve_nonstandard_idle = true
  }
  expect_failures = [var.gpu_idle_seconds]
}

run "test_environments_may_use_a_shorter_cutoff" {
  command = plan
  variables {
    environment_class = "test"
    gpu_idle_seconds  = 120
  }
  assert {
    condition     = jsondecode(aws_ssm_parameter.config.value).idle_seconds == 120 && jsondecode(aws_ssm_parameter.config.value).idle_override_approved == true
    error_message = "A validated non-standard cutoff must reach the hosts together with its approval flag."
  }
}

run "explicit_approval_allows_a_nonstandard_cutoff_in_production" {
  command = plan
  variables {
    gpu_idle_seconds         = 1800
    approve_nonstandard_idle = true
  }
  assert {
    condition     = jsondecode(aws_ssm_parameter.config.value).idle_seconds == 1800
    error_message = "Approved override must be applied."
  }
}

run "spot_is_rejected" {
  command = plan
  variables {
    gpu_purchase_mode = "spot"
  }
  expect_failures = [var.gpu_purchase_mode]
}

run "release_must_be_content_addressed" {
  command = plan
  variables {
    release_key = "releases/latest/lab-release.tar.gz"
  }
  expect_failures = [var.release_key]
}

run "operator_logins_must_look_like_logins" {
  command = plan
  variables {
    operator_logins = ["not-a-login"]
  }
  expect_failures = [var.operator_logins]
}

run "amis_must_be_pinned" {
  command = plan
  variables {
    gpu_ami_id = "latest"
  }
  expect_failures = [var.gpu_ami_id]
}

run "availability_zone_must_belong_to_the_region" {
  command = plan
  variables {
    availability_zone = "eu-west-1a"
  }
  expect_failures = [var.availability_zone]
}

run "optional_alerting_needs_recipients" {
  command = plan
  variables {
    enable_watchdog    = true
    monthly_budget_usd = 400
    alert_emails       = ["operator@example.com"]
  }
  assert {
    condition     = length(module.watchdog) == 1 && length(module.budget) == 1
    error_message = "Watchdog and budget must be created when enabled."
  }
}
