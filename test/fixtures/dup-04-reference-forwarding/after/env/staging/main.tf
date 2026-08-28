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

variable "bucket_name" {
  description = "Name of this environment's log bucket."
  type        = string
  default     = "infraweaver-fixture-staging-logs"
}

module "logs" {
  source = "../../modules/logs"

  bucket = var.bucket_name
}
