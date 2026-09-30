# Access logs for the edge tier.
# Retained per the logging standard.

resource "aws_s3_bucket" "logs" {
  bucket = "acme-logs"
}
