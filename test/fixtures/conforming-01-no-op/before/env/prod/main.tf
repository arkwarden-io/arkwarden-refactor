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

variable "environment" {
  type        = string
  description = "Deployment environment."
  default     = "prod"
}

module "data" {
  source = "../../modules/s3"

  bucket_name        = "infraweaver-fixture-prod-data"
  versioning_enabled = true

  tags = {
    Environment = var.environment
  }
}

output "data_bucket_arn" {
  value       = module.data.bucket_arn
  description = "ARN of the data bucket."
}
