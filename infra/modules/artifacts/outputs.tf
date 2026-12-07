output "release_bucket" {
  value = aws_s3_bucket.this["releases"].id
}

output "backup_bucket" {
  value = aws_s3_bucket.this["backups"].id
}
