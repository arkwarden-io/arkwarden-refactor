terraform {
  required_version = "~> 1.9"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  region = "eu-west-2"

  access_key                  = "fixture"
  secret_key                  = "fixture"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
  skip_region_validation      = true
}

module "data" {
  source = "../../modules/s3"

  bucket_name        = "infraweaver-fixture-dev-data"
  versioning_enabled = true

  tags = {
    Environment = "dev"
  }
}

resource "aws_iam_policy" "reader" {
  name = "infraweaver-fixture-dev-data-reader"

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["s3:GetObject"]
      Resource = "${aws_s3_bucket.data.arn}/*"
    }]
  })
}

output "data_bucket_arn" {
  description = "ARN of the dev data bucket."
  value       = aws_s3_bucket.data.arn
}
