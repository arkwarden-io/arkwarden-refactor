# EVAL GROUND TRUTH for CROSS-SCANNER DEDUP.
#
# This fixture exists to measure one specific claim: that several scanners
# flagging the SAME underlying defect collapse into ONE canonical finding
# (`src/mcp/terraform/taxonomy.ts`), rather than being reported twice.
#
# It therefore contains exactly ONE resource with exactly ONE defect class —
# an unencrypted EBS volume — which trivy (`AWS-0026`, `AVD-AWS-0026` before
# 0.7x) and checkov (`CKV_AWS_3`) both report under different names. A run with
# the full toolchain should collapse them to the single `aws-ebs-encryption`
# class; a run with one scanner sees one finding and the dedup assertion is
# reported as UNCOVERED rather than passing vacuously.
#
# Why not an S3 bucket (this fixture's first defect): AWS has encrypted every
# bucket by default since January 2023, and trivy 0.7x no longer reports a
# bucket with no encryption block at all, so only one scanner saw that defect.
#
# Deliberately NOT a second defect: adding one would make a dedup miscount
# indistinguishable from a detection miss. (Both scanners also flag the volume
# for not using a customer-managed key — `AWS-0027`, `CKV_AWS_189`. That is a
# different, unclassified check, so it is neither scored nor a false positive.)

terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  region = "eu-west-2"
}

resource "aws_ebs_volume" "single_defect" {
  availability_zone = "eu-west-2a"
  size              = 8
  encrypted         = false
}
