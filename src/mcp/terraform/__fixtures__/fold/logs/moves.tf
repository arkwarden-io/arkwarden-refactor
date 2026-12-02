moved {
  from = aws_cloudwatch_log_group.api
  to   = aws_cloudwatch_log_group.cloudwatch_log_groups["api"]
}

moved {
  from = aws_cloudwatch_log_group.web
  to   = aws_cloudwatch_log_group.cloudwatch_log_groups["web"]
}

moved {
  from = aws_cloudwatch_log_group.worker
  to   = aws_cloudwatch_log_group.cloudwatch_log_groups["worker"]
}
