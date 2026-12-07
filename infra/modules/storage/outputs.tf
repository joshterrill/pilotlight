output "worker_data_volume_id" {
  value = aws_ebs_volume.worker_data.id
}

output "gpu_model_volume_id" {
  value = aws_ebs_volume.gpu_models.id
}
