resource "aws_cloudwatch_log_group" "this" {
  name              = var.name
  retention_in_days = var.retention_in_days
  tags              = var.tags
}

resource "aws_cloudwatch_log_stream" "this" {
  name           = var.name
  log_group_name = aws_cloudwatch_log_group.this.name
}

resource "aws_cloudwatch_log_metric_filter" "this" {
  name           = var.name
  pattern        = "ERROR"
  log_group_name = aws_cloudwatch_log_group.this.name

  metric_transformation {
    name      = var.name
    namespace = "infraweaver/fixture"
    value     = "1"
  }
}
