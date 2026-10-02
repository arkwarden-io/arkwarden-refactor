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
  source   = "../../modules/bucket"
  for_each = toset(["logs", "artifacts"])

  bucket_name = "infraweaver-fixture-dev-${each.key}"

  tags = {
    Environment = "dev"
    Purpose     = each.key
  }
}

moved {
  from = aws_s3_bucket.data["logs"]
  to   = module.data["logs"].aws_s3_bucket.this
}

moved {
  from = aws_s3_bucket.data["artifacts"]
  to   = module.data["artifacts"].aws_s3_bucket.this
}
