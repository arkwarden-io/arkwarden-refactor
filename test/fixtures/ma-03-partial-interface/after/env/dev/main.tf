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

  bucket_name         = "infraweaver-fixture-dev-data"
  force_destroy       = true
  object_lock_enabled = true

  tags = {
    Environment = "dev"
  }
}

moved {
  from = aws_s3_bucket.data
  to   = module.data.aws_s3_bucket.this
}
