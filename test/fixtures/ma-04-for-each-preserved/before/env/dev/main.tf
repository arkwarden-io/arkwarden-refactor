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

resource "aws_s3_bucket" "data" {
  for_each = local.buckets

  bucket = "infraweaver-fixture-dev-${each.key}"

  tags = {
    Environment = "dev"
    Purpose     = each.key
  }
}
