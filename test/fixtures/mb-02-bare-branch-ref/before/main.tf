terraform {
  required_version = ">= 1.9.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

module "tagged" {
  source = "git::https://github.com/exampleorg/tf-modules//s3?ref=v1.2.0"

  bucket_name = "infraweaver-fixture-tagged"
}

module "shad" {
  source = "git::https://github.com/exampleorg/tf-modules//s3?ref=9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c"

  bucket_name = "infraweaver-fixture-shad"
}

module "branched" {
  source = "git::https://github.com/exampleorg/tf-modules//s3?ref=main"

  bucket_name = "infraweaver-fixture-branched"
}

module "unrefd" {
  source = "git::https://github.com/exampleorg/tf-modules//s3"

  bucket_name = "infraweaver-fixture-unrefd"
}
