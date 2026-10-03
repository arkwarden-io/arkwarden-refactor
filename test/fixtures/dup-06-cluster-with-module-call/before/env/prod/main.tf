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

  bucket_name        = "infraweaver-fixture-prod-data"
  versioning_enabled = true

  tags = {
    Environment = "prod"
  }
}

resource "aws_cloudwatch_log_group" "app" {
  name              = "/infraweaver-fixture/prod/app"
  retention_in_days = 30

  tags = {
    Environment = "prod"
  }
}

resource "aws_ssm_parameter" "data_bucket" {
  name  = "/infraweaver-fixture/prod/data-bucket"
  type  = "String"
  value = module.data.bucket_id
}
