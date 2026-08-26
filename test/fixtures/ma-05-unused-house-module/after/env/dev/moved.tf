moved {
  from = aws_cloudwatch_log_group.app
  to   = module.app.aws_cloudwatch_log_group.this
}

moved {
  from = aws_cloudwatch_log_stream.app
  to   = module.app.aws_cloudwatch_log_stream.this
}

moved {
  from = aws_cloudwatch_log_metric_filter.app
  to   = module.app.aws_cloudwatch_log_metric_filter.this
}
