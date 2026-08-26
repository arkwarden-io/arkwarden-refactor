terraform {
  required_version = ">= 1.9.0"
}

# --- pinned ------------------------------------------------------------------

# An exact version. The only registry form that resolves to the same module code
# on every `init`.
module "bucket" {
  source  = "terraform-aws-modules/s3-bucket/aws"
  version = "4.1.2"

  bucket = "infraweaver-fixture-bucket"
}

# The explicit-equality spelling of the same thing.
module "kms" {
  source  = "terraform-aws-modules/kms/aws"
  version = "= 2.2.1"
}

# A prerelease is still an exact version.
module "sqs" {
  source  = "terraform-aws-modules/sqs/aws"
  version = "4.2.0-rc.1"
}

# --- floats ------------------------------------------------------------------

# Pessimistic constraint. Bounded to a major, and still not a pin: 5.1.0 today,
# 5.9.4 next month, with no change to this file.
module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "~> 5.0"
}

# A range. Bounded on both sides, and still not one revision.
module "iam" {
  source  = "terraform-aws-modules/iam/aws"
  version = ">= 5.0, < 6.0"
}

# Floats ACROSS a major boundary — the dangerous one. A `terraform init` after
# the module's next major release adopts breaking changes silently.
module "eks" {
  source  = "terraform-aws-modules/eks/aws"
  version = ">= 19.0"
}

# No constraint at all: whatever the registry considers latest.
module "rds" {
  source = "terraform-aws-modules/rds/aws"
}
