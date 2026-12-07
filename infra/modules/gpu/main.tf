# Deliberately no aws_ec2_instance_state resource: a no-op `terraform apply` must never wake a stopped GPU.

resource "aws_instance" "this" {
  ami                         = var.ami_id
  instance_type               = var.instance_type
  subnet_id                   = var.subnet_id
  private_ip                  = var.private_ip
  vpc_security_group_ids      = [var.security_group_id]
  iam_instance_profile        = var.instance_profile
  associate_public_ip_address = var.associate_public_ip
  user_data                   = var.user_data
  user_data_replace_on_change = false
  monitoring                  = false

  # The idle guard runs `systemctl poweroff`; this turns that into an EC2 stop instead of a terminate.
  instance_initiated_shutdown_behavior = "stop"
  disable_api_termination              = true

  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
    http_protocol_ipv6          = "disabled"
    instance_metadata_tags      = "disabled"
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = var.root_gib
    encrypted             = true
    kms_key_id            = var.kms_key_arn
    delete_on_termination = true
    tags                  = { Name = "${var.name}-gpu-root", Role = "gpu" }
  }

  tags = { Name = "${var.name}-gpu", Role = "gpu" }

  lifecycle {
    ignore_changes = [volume_tags]
  }
}

# Lives here, not in the iam module: the policy names this instance's ARN, which would otherwise be a dependency cycle.
resource "aws_iam_role_policy" "worker_gpu_lifecycle" {
  name = "gpu-start-stop"
  role = var.worker_role_name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid      = "StartStopManagedGpuOnly"
      Effect   = "Allow"
      Action   = ["ec2:StartInstances", "ec2:StopInstances"]
      Resource = [aws_instance.this.arn]
      Condition = {
        StringEquals = {
          "aws:ResourceTag/Project"     = var.project
          "aws:ResourceTag/Environment" = var.environment
          "aws:ResourceTag/Role"        = "gpu"
        }
      }
    }]
  })
}
