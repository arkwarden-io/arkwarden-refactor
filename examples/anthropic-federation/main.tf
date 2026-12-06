# Keyless Anthropic for ArkWarden Refactor: let a GitHub Actions job swap its OIDC token for a
# short-lived Anthropic access token (workload identity federation), so no ANTHROPIC_API_KEY
# is stored in the repository.
#
# Apply this once, with an organization admin credential (a profile with the `org:admin`
# scope). Then set the two outputs as repository VARIABLES (not secrets) and follow
# docs/models.md "Keyless Anthropic (workload identity federation)".

terraform {
  required_version = ">= 1.0"

  required_providers {
    anthropic = {
      source  = "anthropics/anthropic"
      version = "~> 0.1"
    }
  }
}

variable "organization_id" {
  description = "UUID of your Anthropic organization (Claude Console settings, or `ant auth status`)."
  type        = string
}

variable "workspace_id" {
  description = "The `wrkspc_...` workspace the rule is enabled in, and so the one Claude Code's usage is billed to and limited by."
  type        = string
}

variable "additional_workspace_ids" {
  description = "Further workspaces to enable the same rule in. The service account must be a member of each one."
  type        = set(string)
  default     = []
}

variable "repository" {
  description = "The GitHub repository the job runs in, as `owner/name` (the token's `repository` claim)."
  type        = string
}

variable "ref" {
  description = "The Git ref the job must run on (the token's `ref` claim). Only runs on this ref can get a token."
  type        = string
  default     = "refs/heads/main"
}

variable "workflow_file" {
  description = "Path of the workflow that runs ArkWarden, inside the repository. Only jobs of this file can get a token."
  type        = string
  default     = ".github/workflows/arkwarden.yml"
}

provider "anthropic" {
  organization_id = var.organization_id
}

# The identity the workflow acts as. It holds no credentials: the rule below is what lets a
# matching job act as it.
resource "anthropic_service_account" "arkwarden_ci" {
  name        = "arkwarden-ci"
  description = "ArkWarden Refactor running in GitHub Actions"
}

# The service account must be a member of every workspace the rule is enabled in.
resource "anthropic_workspace_service_account" "arkwarden_ci" {
  for_each = setunion([var.workspace_id], var.additional_workspace_ids)

  workspace_id       = each.value
  service_account_id = anthropic_service_account.arkwarden_ci.id
  workspace_role     = "workspace_developer"
}

# Trust GitHub Actions' token issuer. Its `iss` claim is this URL.
resource "anthropic_federation_issuer" "github_actions" {
  name       = "github-actions"
  issuer_url = "https://token.actions.githubusercontent.com"
}

# A job gets a token only when its OIDC claims match, exactly: this repository, on this ref, in
# this workflow file. The workflow file matters: a `pull_request_target` job runs on the default
# branch with the repository's own claims, even for a fork's pull request, so repository and ref
# alone would let any such workflow get a token. Never trigger the ArkWarden workflow itself on
# pull_request_target.
resource "anthropic_federation_rule" "arkwarden_ci" {
  name        = "arkwarden-ci"
  description = "${var.repository} on ${var.ref}"
  issuer_id   = anthropic_federation_issuer.github_actions.id

  match = {
    audience = "https://api.anthropic.com"
    claims = {
      repository   = var.repository
      ref          = var.ref
      workflow_ref = "${var.repository}/${var.workflow_file}@${var.ref}"
    }
  }

  oauth_scope            = "workspace:inference"
  token_lifetime_seconds = 3600

  target = {
    service_account = {
      service_account_id = anthropic_service_account.arkwarden_ci.id
    }
  }

  workspace_id = var.workspace_id

  depends_on = [anthropic_workspace_service_account.arkwarden_ci]
}

resource "anthropic_federation_rule_workspace" "additional" {
  for_each = var.additional_workspace_ids

  federation_rule_id = anthropic_federation_rule.arkwarden_ci.id
  workspace_id       = each.value
}

output "repository_variable_ANTHROPIC_FEDERATION_RULE_ID" {
  description = "Set this as the repository variable ANTHROPIC_FEDERATION_RULE_ID."
  value       = anthropic_federation_rule.arkwarden_ci.id
}

output "repository_variable_ANTHROPIC_ORGANIZATION_ID" {
  description = "Set this as the repository variable ANTHROPIC_ORGANIZATION_ID."
  value       = var.organization_id
}
