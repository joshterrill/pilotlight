output "aws_account_id" {
  value = local.account_id
}

output "state_bucket" {
  value = aws_s3_bucket.state.id
}

output "release_bucket" {
  value = module.artifacts.release_bucket
}

output "backup_bucket" {
  value = module.artifacts.backup_bucket
}

output "deployer_role_arn" {
  description = "Set as deploy_role_arn in the lab environment to deploy with scoped permissions. null if not created."
  value       = one(aws_iam_role.deployer[*].arn)
}

output "backend_hcl" {
  description = "Contents of infra/environments/lab/backend.hcl."
  value       = <<-EOT
    bucket       = "${aws_s3_bucket.state.id}"
    key          = "${var.environment}/terraform.tfstate"
    region       = "${var.aws_region}"
    encrypt      = true
    use_lockfile = true
  EOT
}
