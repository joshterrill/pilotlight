# Alerts only, by design: an AWS-side signal cannot see downloads or long prefills, so it must never stop the GPU.

data "archive_file" "lambda" {
  type        = "zip"
  output_path = "${path.module}/.build/watchdog.zip"
  source {
    filename = "index.py"
    content  = <<-PY
      import datetime, os, boto3

      def handler(event, context):
          ec2 = boto3.client("ec2")
          instance = ec2.describe_instances(InstanceIds=[os.environ["GPU_INSTANCE_ID"]])["Reservations"][0]["Instances"][0]
          if instance["State"]["Name"] != "running":
              return {"state": instance["State"]["Name"]}
          hours = (datetime.datetime.now(datetime.timezone.utc) - instance["LaunchTime"]).total_seconds() / 3600
          if hours > float(os.environ["SESSION_CAP_HOURS"]):
              boto3.client("sns").publish(
                  TopicArn=os.environ["TOPIC_ARN"],
                  Subject="Lab GPU has been running a long time",
                  Message=f"GPU {instance['InstanceId']} has been running for {hours:.1f} hours "
                          f"(cap {os.environ['SESSION_CAP_HOURS']}). Check the dashboard; stop it from the "
                          "EC2 console if the lab's own controls are not responding.",
              )
          return {"state": "running", "hours": hours}
    PY
  }
}

resource "aws_sns_topic" "alerts" {
  name = "${var.name}-alerts"
}

resource "aws_sns_topic_subscription" "email" {
  for_each  = toset(var.alert_emails)
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = each.value
}

resource "aws_iam_role" "lambda" {
  name = "${var.name}-watchdog"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "lambda.amazonaws.com" } }]
  })
}

resource "aws_iam_role_policy" "lambda" {
  name = "watchdog"
  role = aws_iam_role.lambda.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["ec2:DescribeInstances"], Resource = "*" },
      { Effect = "Allow", Action = ["sns:Publish"], Resource = aws_sns_topic.alerts.arn },
      { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.lambda.arn}:*" },
    ]
  })
}

resource "aws_cloudwatch_log_group" "lambda" {
  name              = "/aws/lambda/${var.name}-watchdog"
  retention_in_days = 14
}

resource "aws_lambda_function" "watchdog" {
  function_name    = "${var.name}-watchdog"
  role             = aws_iam_role.lambda.arn
  runtime          = "python3.13"
  handler          = "index.handler"
  filename         = data.archive_file.lambda.output_path
  source_code_hash = data.archive_file.lambda.output_base64sha256
  timeout          = 30
  environment {
    variables = {
      GPU_INSTANCE_ID   = var.gpu_instance_id
      SESSION_CAP_HOURS = tostring(var.session_cap_hours)
      TOPIC_ARN         = aws_sns_topic.alerts.arn
    }
  }
  depends_on = [aws_cloudwatch_log_group.lambda]
}

resource "aws_cloudwatch_event_rule" "schedule" {
  name                = "${var.name}-watchdog"
  schedule_expression = "rate(15 minutes)"
}

resource "aws_cloudwatch_event_target" "lambda" {
  rule = aws_cloudwatch_event_rule.schedule.name
  arn  = aws_lambda_function.watchdog.arn
}

resource "aws_lambda_permission" "events" {
  statement_id  = "AllowEventBridge"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.watchdog.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.schedule.arn
}
