moved {
  from = aws_s3_bucket.logs
  to   = module.logs.aws_s3_bucket.logs
}
