moved {
  from = aws_s3_bucket.logs
  to   = module.logs.aws_s3_bucket.logs
}

moved {
  from = aws_s3_bucket_versioning.logs
  to   = module.logs.aws_s3_bucket_versioning.logs
}
