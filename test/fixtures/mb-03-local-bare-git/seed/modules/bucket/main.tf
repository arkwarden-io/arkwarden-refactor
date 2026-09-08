# The module the harness seeds the bare repo with. `before/` calls it seven ways
# as `git::file:///srv/modules/terraform-aws-s3.git//modules/bucket?ref=…`; the
# resolution test turns this directory into that repo (tags, branches, a real
# commit SHA) and rewrites the placeholder host to the temporary path.
#
# Deliberately provider-free — a `terraform_data` stand-in rather than an
# `aws_s3_bucket` — so `terraform init` resolves the git sources and NOTHING
# else: no provider download, no network. The property under test is git
# resolution, and a provider fetch in the same step would be a second reason
# for the same failure.
variable "name" {
  type        = string
  description = "Logical name of the bucket this module stands in for."
}

resource "terraform_data" "bucket" {
  input = var.name
}

output "name" {
  value = terraform_data.bucket.output
}
