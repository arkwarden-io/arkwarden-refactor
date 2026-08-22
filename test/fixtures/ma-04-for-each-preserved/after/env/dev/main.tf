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

# One block PER KEY, and that is not a style choice.
#
# The repetition moved LEVEL: it was on the resource (aws_s3_bucket.data["logs"])
# and is now on the module call (module.data["logs"].aws_s3_bucket.this). The
# instance key therefore sits at a different position in the address, so there is
# no single unindexed block that maps one collection onto the other — Terraform
# reads `to = module.data.aws_s3_bucket.this` as an address that does not exist
# and plans a destroy plus a create for every instance.
#
# Verified against Terraform: with these blocks the plan is two no-ops carrying
# previous_address. The unindexed form is kept in must_reject-unkeyed-move/,
# where Terraform plans 2 deletes and 2 creates.
moved {
  from = aws_s3_bucket.data["logs"]
  to   = module.data["logs"].aws_s3_bucket.this
}

moved {
  from = aws_s3_bucket.data["artifacts"]
  to   = module.data["artifacts"].aws_s3_bucket.this
}
