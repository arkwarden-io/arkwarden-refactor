moved {
  from = aws_s3_bucket.assets
  to   = module.assets.aws_s3_bucket.assets
}

moved {
  from = aws_s3_bucket_versioning.assets
  to   = module.assets.aws_s3_bucket_versioning.assets
}
