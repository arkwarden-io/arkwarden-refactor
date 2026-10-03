moved {
  from = module.data
  to   = module.app.module.data
}

moved {
  from = aws_cloudwatch_log_group.app
  to   = module.app.aws_cloudwatch_log_group.app
}

moved {
  from = aws_ssm_parameter.data_bucket
  to   = module.app.aws_ssm_parameter.data_bucket
}
