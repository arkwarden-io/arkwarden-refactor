moved {
  from = aws_s3_bucket.data
  to   = module.data.aws_s3_bucket.this
}

moved {
  from = aws_s3_bucket_policy.data
  to   = module.data.aws_s3_bucket_policy.this
}
