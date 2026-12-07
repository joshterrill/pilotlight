# device_name below is nominal: NVMe instances ignore it, and the hosts locate each volume by its volume ID.

resource "aws_ebs_volume" "worker_data" {
  availability_zone = var.availability_zone
  type              = "gp3"
  size              = var.worker_data_gib
  encrypted         = true
  kms_key_id        = var.kms_key_arn
  tags              = { Name = "${var.name}-worker-data", Role = "worker", Mount = "/srv/lab" }

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_ebs_volume" "gpu_models" {
  availability_zone = var.availability_zone
  type              = "gp3"
  size              = var.gpu_model_gib
  iops              = var.gpu_model_iops
  throughput        = var.gpu_model_throughput_mibps
  encrypted         = true
  kms_key_id        = var.kms_key_arn
  tags              = { Name = "${var.name}-gpu-models", Role = "gpu", Mount = "/srv/models" }

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_volume_attachment" "worker_data" {
  device_name                    = "/dev/sdf"
  volume_id                      = aws_ebs_volume.worker_data.id
  instance_id                    = var.worker_instance_id
  stop_instance_before_detaching = true
}

resource "aws_volume_attachment" "gpu_models" {
  device_name                    = "/dev/sdf"
  volume_id                      = aws_ebs_volume.gpu_models.id
  instance_id                    = var.gpu_instance_id
  stop_instance_before_detaching = true
}
