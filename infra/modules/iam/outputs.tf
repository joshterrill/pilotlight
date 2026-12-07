output "worker_instance_profile" {
  value = aws_iam_instance_profile.host["worker"].name
}

output "gpu_instance_profile" {
  value = aws_iam_instance_profile.host["gpu"].name
}

output "worker_role_name" {
  value = aws_iam_role.host["worker"].name
}

output "gpu_role_name" {
  value = aws_iam_role.host["gpu"].name
}
