# ./start-worker.sh reads worker_instance_id, aws_region, aws_account_id, project, environment, dashboard_url and
# dashboard_port_forward by name.

output "aws_region" {
  value = var.aws_region
}

output "aws_account_id" {
  value = data.aws_caller_identity.current.account_id
}

output "project" {
  value = var.project
}

output "environment" {
  value = var.environment
}

output "worker_instance_id" {
  value = module.worker.instance_id
}

output "gpu_instance_id" {
  value = module.gpu.instance_id
}

output "worker_private_ip" {
  value = local.worker_private_ip
}

output "gpu_private_ip" {
  value = local.gpu_private_ip
}

output "worker_data_volume_id" {
  value = module.storage.worker_data_volume_id
}

output "gpu_model_volume_id" {
  value = module.storage.gpu_model_volume_id
}

output "release" {
  value = { key = var.release_key, sha256 = var.release_sha256, version = var.release_version }
}

output "parameter_prefix" {
  value = local.parameter_prefix
}

output "access_mode" {
  value = var.access_mode
}

output "dashboard_url" {
  description = "Where the dashboard is served. Empty for private access with no proxy of your own: use dashboard_port_forward."
  value       = local.dashboard_origin
}

output "dashboard_public_ip" {
  description = "public access only: point an A record for dashboard_domain at this address (done for you when route53_zone_id is set)."
  value       = one(aws_eip.dashboard[*].public_ip)
}

output "dashboard_port_forward" {
  description = "Works in every access mode: run this, then open http://localhost:8080 and sign in with the operator password."
  value       = "aws ssm start-session --region ${var.aws_region} --target ${module.worker.instance_id} --document-name AWS-StartPortForwardingSession --parameters portNumber=8080,localPortNumber=8080"
}

output "ssm_targets" {
  description = "Session Manager targets: the fallback access path (there is no public SSH)."
  value = {
    worker = "aws ssm start-session --region ${var.aws_region} --target ${module.worker.instance_id}"
    gpu    = "aws ssm start-session --region ${var.aws_region} --target ${module.gpu.instance_id}"
  }
}

output "fixed_cost_inputs" {
  description = "What is billed whether or not the GPU runs. Multiply by current AWS rates (docs/costs.md); no prices are hardcoded here."
  value = {
    worker_instance_type       = var.worker_instance_type
    gp3_gib_total              = var.worker_root_gib + var.worker_data_gib + var.gpu_root_gib + var.gpu_model_gib
    gp3_extra_iops             = max(0, var.gpu_model_iops - 3000)
    gp3_extra_throughput_mibps = max(0, var.gpu_model_throughput_mibps - 125)
    public_ipv4_addresses      = var.network_mode == "public" ? "1 always (worker) + 1 while the GPU runs" : "1 (NAT gateway, plus NAT hourly and per-GB charges)"
    elastic_ip                 = var.access_mode == "public" ? "the worker's address is an Elastic IP: billed at the same rate, but also while the worker is stopped" : "none"
  }
}
