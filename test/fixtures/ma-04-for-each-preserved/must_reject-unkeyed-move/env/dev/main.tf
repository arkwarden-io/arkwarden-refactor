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
  source   = "../../modules/bucket"
  for_each = local.buckets

  bucket_name = "infraweaver-fixture-dev-${each.key}"

  tags = {
    Environment = "dev"
    Purpose     = each.key
  }
}

# WRONG ON PURPOSE, and it was the fixture's own after/ tree until the O1 oracle
# planned it against real state on 2026-08-21.
#
# The claim it encodes — "Terraform moves the whole for_each collection when the
# keys are preserved, so one moved block covers both instances" — is true only
# while the repetition stays at the SAME level of the address. Here it moved from
# the resource to the module call, so the instances are
# module.data["logs"].aws_s3_bucket.this, and `module.data.aws_s3_bucket.this` is
# an address that does not exist.
#
# Measured, not reasoned: Terraform plans 2 deletes (each carrying
# previous_address, so it does recognise the source) and 2 creates. Two buckets
# destroyed and two made. The correct form is one block per key, in after/.
moved {
  from = aws_s3_bucket.data
  to   = module.data.aws_s3_bucket.this
}
