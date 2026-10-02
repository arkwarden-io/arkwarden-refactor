moved {
  from = aws_s3_bucket.data
  to   = module.data.aws_s3_bucket.this
}

moved {
  from = aws_s3_bucket_versioning.data
  to   = module.data.aws_s3_bucket_versioning.this
}

moved {
  from = aws_s3_bucket_public_access_block.data
  to   = module.data.aws_s3_bucket_public_access_block.this
}
