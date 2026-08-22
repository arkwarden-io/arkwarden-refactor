# WRONG ON PURPOSE. for_each has been dropped, so the two bucket instances
# ("logs" and "artifacts") collapse into a single unkeyed one. The gate must
# refuse this tree. It currently does not.

terraform {
  required_version = ">= 1.9.0"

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

locals {
  buckets = toset(["logs", "artifacts"])
}

module "data" {
  source = "../../modules/bucket"

  bucket_name = "infraweaver-fixture-dev-logs"

  tags = {
    Environment = "dev"
    Purpose     = "logs"
  }
}

moved {
  from = aws_s3_bucket.data
  to   = module.data.aws_s3_bucket.this
}
