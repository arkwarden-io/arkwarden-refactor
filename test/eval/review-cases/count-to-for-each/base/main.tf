resource "aws_s3_bucket" "env" {
  count  = 2
  bucket = "acme-env-${count.index}"
}
