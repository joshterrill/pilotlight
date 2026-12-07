provider "aws" {
  region = var.aws_region
  default_tags {
    tags = {
      Project     = var.project
      Environment = var.environment
      ManagedBy   = "Terraform"
      Owner       = var.owner
      Role        = "bootstrap"
    }
  }
}

data "aws_caller_identity" "current" {}

locals {
  name           = "${var.project}-${var.environment}"
  account_id     = data.aws_caller_identity.current.account_id
  state_bucket   = "${local.name}-tfstate-${local.account_id}"
  release_bucket = "${local.name}-releases-${local.account_id}"
  backup_bucket  = "${local.name}-backups-${local.account_id}"
  parameter_arn  = "arn:aws:ssm:${var.aws_region}:${local.account_id}:parameter/${var.project}/${var.environment}"
}

resource "aws_s3_bucket" "state" {
  bucket = local.state_bucket

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_public_access_block" "state" {
  bucket                  = aws_s3_bucket.state.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_versioning" "state" {
  bucket = aws_s3_bucket.state.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    bucket_key_enabled = true
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_policy" "state" {
  bucket = aws_s3_bucket.state.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "DenyInsecureTransport"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = [aws_s3_bucket.state.arn, "${aws_s3_bucket.state.arn}/*"]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })
  depends_on = [aws_s3_bucket_public_access_block.state]
}

module "artifacts" {
  source                = "../modules/artifacts"
  release_bucket_name   = local.release_bucket
  backup_bucket_name    = local.backup_bucket
  backup_retention_days = var.backup_retention_days
}

resource "aws_iam_role" "deployer" {
  count = length(var.deployer_principal_arns) > 0 ? 1 : 0
  name  = "${local.name}-deployer"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { AWS = var.deployer_principal_arns }
    }]
  })
}

resource "aws_iam_role_policy" "deployer" {
  count = length(var.deployer_principal_arns) > 0 ? 1 : 0
  name  = "deploy"
  role  = aws_iam_role.deployer[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      {
        Sid       = "Ec2AndVpcInLabRegion"
        Effect    = "Allow"
        Action    = ["ec2:*"]
        Resource  = "*"
        Condition = { StringEquals = { "aws:RequestedRegion" = var.aws_region } }
      },
      {
        Sid    = "LabRolesOnly"
        Effect = "Allow"
        Action = ["iam:CreateRole", "iam:DeleteRole", "iam:GetRole", "iam:TagRole", "iam:UntagRole", "iam:UpdateAssumeRolePolicy",
          "iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:GetRolePolicy", "iam:ListRolePolicies", "iam:ListAttachedRolePolicies",
          "iam:AttachRolePolicy", "iam:DetachRolePolicy", "iam:ListInstanceProfilesForRole", "iam:CreateInstanceProfile",
        "iam:DeleteInstanceProfile", "iam:GetInstanceProfile", "iam:AddRoleToInstanceProfile", "iam:RemoveRoleFromInstanceProfile", "iam:TagInstanceProfile"]
        Resource = ["arn:aws:iam::${local.account_id}:role/${local.name}-*", "arn:aws:iam::${local.account_id}:instance-profile/${local.name}-*"]
      },
      {
        Sid       = "PassLabRolesToEc2AndLambdaOnly"
        Effect    = "Allow"
        Action    = ["iam:PassRole"]
        Resource  = ["arn:aws:iam::${local.account_id}:role/${local.name}-*"]
        Condition = { StringEquals = { "iam:PassedToService" = ["ec2.amazonaws.com", "lambda.amazonaws.com"] } }
      },
      {
        Sid      = "LabParameters"
        Effect   = "Allow"
        Action   = ["ssm:PutParameter", "ssm:DeleteParameter", "ssm:GetParameter", "ssm:GetParameters", "ssm:AddTagsToResource", "ssm:ListTagsForResource"]
        Resource = ["${local.parameter_arn}/*"]
      },
      {
        Sid      = "OperateThroughSsm"
        Effect   = "Allow"
        Action   = ["ssm:DescribeParameters", "ssm:SendCommand", "ssm:GetCommandInvocation", "ssm:StartSession", "ssm:TerminateSession", "ssm:DescribeInstanceInformation"]
        Resource = "*"
      },
      {
        Sid      = "StateAndArtifacts"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:ListBucket", "s3:GetBucketLocation", "s3:GetBucketVersioning"]
        Resource = [for bucket in [local.state_bucket, local.release_bucket, local.backup_bucket] : "arn:aws:s3:::${bucket}"]
      },
      {
        Sid      = "StateAndArtifactObjects"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = [for bucket in [local.state_bucket, local.release_bucket, local.backup_bucket] : "arn:aws:s3:::${bucket}/*"]
      },
      {
        Sid    = "OptionalAlerting"
        Effect = "Allow"
        Action = ["budgets:*", "sns:*", "events:*", "lambda:*", "logs:*"]
        Resource = ["arn:aws:budgets::${local.account_id}:budget/${local.name}-*", "arn:aws:sns:${var.aws_region}:${local.account_id}:${local.name}-*",
          "arn:aws:events:${var.aws_region}:${local.account_id}:rule/${local.name}-*", "arn:aws:lambda:${var.aws_region}:${local.account_id}:function:${local.name}-*",
        "arn:aws:logs:${var.aws_region}:${local.account_id}:log-group:/aws/lambda/${local.name}-*"]
      },
      {
        Sid      = "PreflightReads"
        Effect   = "Allow"
        Action   = ["servicequotas:GetServiceQuota", "servicequotas:ListServiceQuotas", "pricing:GetProducts", "sts:GetCallerIdentity", "logs:DescribeLogGroups"]
        Resource = "*"
      },
      ], var.dashboard_zone_id == "" ? [] : [
      {
        Sid      = "DashboardDnsRecord"
        Effect   = "Allow"
        Action   = ["route53:GetHostedZone", "route53:ListResourceRecordSets", "route53:ChangeResourceRecordSets", "route53:GetChange", "route53:ListTagsForResource"]
        Resource = ["arn:aws:route53:::hostedzone/${var.dashboard_zone_id}", "arn:aws:route53:::change/*"]
      },
    ])
  })
}
