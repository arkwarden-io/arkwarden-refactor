terraform {
  required_version = "~> 1.9"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.28"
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

# The adoption with NO moved block. Configuration-identical to after/, so O2
# cannot tell them apart; against real state it is a destroy and a create.
module "readonly" {
  source  = "terraform-aws-modules/iam/aws//modules/iam-policy"
  version = "6.8.1"

  name        = "infraweaver-fixture-dev-readonly"
  description = "Read-only access to the dev data bucket."

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ReadDevData"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:ListBucket"]
        Resource = [
          "arn:aws:s3:::infraweaver-fixture-dev-data",
          "arn:aws:s3:::infraweaver-fixture-dev-data/*",
        ]
      },
    ]
  })

  tags = {
    Environment = "dev"
  }
}
