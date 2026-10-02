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

provider "aws" {
  alias  = "replica"
  region = "us-east-1"

  access_key                  = "fixture"
  secret_key                  = "fixture"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
  skip_region_validation      = true
}

module "replica" {
  source = "../../modules/s3"

  providers = {
    aws = aws.replica
  }

  bucket_name        = "infraweaver-fixture-dev-replica"
  versioning_enabled = true

  tags = {
    Environment = "dev"
  }
}

moved {
  from = aws_s3_bucket.replica
  to   = module.replica.aws_s3_bucket.this
}

moved {
  from = aws_s3_bucket_versioning.replica
  to   = module.replica.aws_s3_bucket_versioning.this
}

moved {
  from = aws_s3_bucket_public_access_block.replica
  to   = module.replica.aws_s3_bucket_public_access_block.this
}
