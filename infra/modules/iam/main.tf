locals {
  roles            = toset(["worker", "gpu"])
  parameter_prefix = "arn:aws:ssm:${var.region}:${var.account_id}:parameter${var.parameter_prefix}"
  release_objects  = "arn:aws:s3:::${var.release_bucket}/releases/*"
  backup_bucket    = "arn:aws:s3:::${var.backup_bucket}"
  backup_objects   = "${local.backup_bucket}/backups/${var.environment}/*"

  base_statements = [
    {
      Sid      = "ReadReleaseArtifacts"
      Effect   = "Allow"
      Action   = ["s3:GetObject"]
      Resource = [local.release_objects]
    },
  ]

  kms_statements = var.kms_key_arn == null ? [] : [{
    Sid      = "DecryptLabSecrets"
    Effect   = "Allow"
    Action   = ["kms:Decrypt"]
    Resource = [var.kms_key_arn]
  }]
}

resource "aws_iam_role" "host" {
  for_each = local.roles
  name     = "${var.name}-${each.key}"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "ec2.amazonaws.com" } }]
  })
  max_session_duration = 3600
  tags                 = { Role = each.key }
}

resource "aws_iam_instance_profile" "host" {
  for_each = local.roles
  name     = "${var.name}-${each.key}"
  role     = aws_iam_role.host[each.key].name
}

resource "aws_iam_role_policy_attachment" "ssm_core" {
  for_each   = local.roles
  role       = aws_iam_role.host[each.key].name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy" "host" {
  for_each = local.roles
  name     = "runtime"
  role     = aws_iam_role.host[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(local.base_statements, local.kms_statements, [
      {
        Sid      = "ReadOwnAndSharedParameters"
        Effect   = "Allow"
        Action   = ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath"]
        Resource = ["${local.parameter_prefix}/${each.key}/*", "${local.parameter_prefix}/shared/*"]
      },
    ])
  })
}

resource "aws_iam_role_policy" "worker_extra" {
  name = "observe-and-backup"
  role = aws_iam_role.host["worker"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # Describe* does not support resource-level permissions; pin it to the lab's region instead.
        Sid       = "DescribeInstances"
        Effect    = "Allow"
        Action    = ["ec2:DescribeInstances", "ec2:DescribeInstanceStatus"]
        Resource  = "*"
        Condition = { StringEquals = { "aws:RequestedRegion" = var.region } }
      },
      {
        Sid      = "WriteBackups"
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:GetObject"]
        Resource = [local.backup_objects]
      },
      {
        Sid       = "ListBackups"
        Effect    = "Allow"
        Action    = ["s3:ListBucket"]
        Resource  = [local.backup_bucket]
        Condition = { StringLike = { "s3:prefix" = ["backups/${var.environment}/*"] } }
      },
    ]
  })
}
