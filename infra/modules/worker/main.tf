# Deliberately no aws_ec2_instance_state resource: the operator may shut the worker down from the dashboard, and a
# later `terraform apply` must leave it stopped.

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

  # The dashboard's "Shut down worker" is an OS poweroff; this turns that into an EC2 stop instead of a terminate.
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
    tags                  = { Name = "${var.name}-worker-root", Role = "worker" }
  }

  tags = { Name = "${var.name}-worker", Role = "worker" }

  lifecycle {
    # Tags on the root volume are managed through root_block_device above.
    ignore_changes = [volume_tags]
  }
}
