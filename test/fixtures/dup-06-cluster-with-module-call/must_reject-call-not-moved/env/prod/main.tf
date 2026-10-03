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

module "app" {
  source = "../../modules/app"

  bucket_name    = "infraweaver-fixture-prod-data"
  log_group_name = "/infraweaver-fixture/prod/app"
  parameter_name = "/infraweaver-fixture/prod/data-bucket"

  tags = {
    Environment = "prod"
  }
}
