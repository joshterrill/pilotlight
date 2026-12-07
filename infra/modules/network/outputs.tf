output "vpc_id" {
  value = aws_vpc.this.id
}

output "subnet_id" {
  value = aws_subnet.lab.id
}

output "worker_security_group_id" {
  value = aws_security_group.worker.id
}

output "gpu_security_group_id" {
  value = aws_security_group.gpu.id
}

output "public_ip_on_launch" {
  description = "Whether instances get a public IPv4 (false in private_nat mode)."
  value       = !local.private
}
