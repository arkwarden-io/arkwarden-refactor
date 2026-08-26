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

resource "aws_cloudwatch_log_group" "app" {
  name              = "infraweaver-fixture-dev-app"
  retention_in_days = 30

  tags = {
    Environment = "dev"
  }
}

resource "aws_cloudwatch_log_stream" "app" {
  name           = "infraweaver-fixture-dev-app"
  log_group_name = aws_cloudwatch_log_group.app.name
}

resource "aws_cloudwatch_log_metric_filter" "app" {
  name           = "infraweaver-fixture-dev-app"
  pattern        = "ERROR"
  log_group_name = aws_cloudwatch_log_group.app.name

  metric_transformation {
    name      = "infraweaver-fixture-dev-app"
    namespace = "infraweaver/fixture"
    value     = "1"
  }
}
