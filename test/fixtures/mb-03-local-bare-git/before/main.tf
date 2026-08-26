terraform {
  required_version = ">= 1.9.0"
}

# --- pinned, and provably so -------------------------------------------------

# A release tag on a local bare repo. `file://` is a real git transport, so this
# is the same resolution path as a GitHub source with the network removed.
module "bucket_tagged" {
  source = "git::file:///srv/modules/terraform-aws-s3.git//modules/bucket?ref=v1.4.0"

  name = "tagged"
}

# A commit SHA — the only ref that is immutable rather than pinned by convention.
module "bucket_sha" {
  source = "git::file:///srv/modules/terraform-aws-s3.git//modules/bucket?ref=4d5c0b3a2918e7f6d5c4b3a2918e7f6d5c4b3a29"

  name = "sha"
}

# A fully-qualified tag ref. Says which namespace it is outright, so it needs no
# shape-matching of the leaf.
module "bucket_qualified_tag" {
  source = "git::file:///srv/modules/terraform-aws-s3.git//modules/bucket?ref=refs/tags/v1.4.0"

  name = "qualified"
}

# --- NOT pinned, and the source alone says so --------------------------------

# An integration branch. Resolves to different module code tomorrow.
module "bucket_branch" {
  source = "git::file:///srv/modules/terraform-aws-s3.git//modules/bucket?ref=develop"

  name = "branch"
}

# A fully-qualified BRANCH ref, which the semver-looking leaf would otherwise
# have been read as a tag.
module "bucket_qualified_branch" {
  source = "git::file:///srv/modules/terraform-aws-s3.git//modules/bucket?ref=refs/heads/v1.4.0"

  name = "qualified_branch"
}

# No ref at all: whatever the default branch holds when this runs.
module "bucket_floating" {
  source = "git::file:///srv/modules/terraform-aws-s3.git//modules/bucket"

  name = "floating"
}

# --- undecidable, and declared as such ---------------------------------------

# Neither a forge default name, nor a SHA, nor semver-shaped. Could be a tag,
# could be a branch; only the remote's refs can settle it.
module "bucket_ambiguous" {
  source = "git::file:///srv/modules/terraform-aws-s3.git//modules/bucket?ref=release-2024"

  name = "ambiguous"
}
