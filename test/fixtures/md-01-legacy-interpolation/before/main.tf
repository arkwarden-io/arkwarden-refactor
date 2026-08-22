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

variable "name" {
  type        = string
  description = "Base name for the bucket."
  default     = "infraweaver-fixture"
}

variable "environment" {
  type        = string
  description = "Deployment environment."
  default     = "dev"
}

resource "aws_s3_bucket" "data" {
  bucket = "${var.name}"

  tags = {
    Environment = "${var.environment}"
    Managed     = "${local.managed_by}"

    # Not redundant: a template with surrounding literal text.
    Label = "prefix-${var.name}"

    # Not an interpolation at all: $$ is an escaped literal dollar.
    Literal = "$${not_interpolation}"
  }
}

locals {
  managed_by = "terraform"
}
