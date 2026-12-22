terraform {
  required_version = "~> 1.5"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

resource "aws_sns_topic" "alerts" {
  for_each = toset(["0", "1"])
  name     = "ark-golden-alerts-${each.key}"
}
