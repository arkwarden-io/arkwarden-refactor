resource "aws_s3_bucket" "env" {
  for_each = toset(["dev", "prod"])
  bucket   = "acme-env-${each.key}"
}
