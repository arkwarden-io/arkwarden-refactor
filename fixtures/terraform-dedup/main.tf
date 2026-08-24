# EVAL GROUND TRUTH for CROSS-SCANNER DEDUP.
#
# This fixture exists to measure one specific claim: that several scanners
# flagging the SAME underlying defect collapse into ONE canonical finding
# (`src/mcp/terraform/taxonomy.ts`), rather than being reported three times.
#
# It therefore contains exactly ONE resource with exactly ONE defect class —
# an unencrypted S3 bucket — which trivy (`AVD-AWS-0088`), checkov
# (`CKV_AWS_19`) and the tfsec-lineage rule id all report under different
# names. A run with the full toolchain should collapse them to the single
# `aws-s3-encryption` class; a run with one scanner sees one finding and the
# dedup assertion is reported as UNCOVERED rather than passing vacuously.
#
# Deliberately NOT a second defect: adding one would make a dedup miscount
# indistinguishable from a detection miss.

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

resource "aws_s3_bucket" "single_defect" {
  bucket = "iw-eval-dedup-bucket"
}
