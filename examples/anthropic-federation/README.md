# Keyless Anthropic with workload identity federation

Lets ArkWarden Refactor run against Anthropic's API from GitHub Actions with no stored
`ANTHROPIC_API_KEY`. The job's OIDC token is exchanged for a short-lived Anthropic access
token, and only a job that matches the rule, on the repository, ref and workflow file you name, can get one.

`main.tf` creates, with the [`anthropics/anthropic`](https://registry.terraform.io/providers/anthropics/anthropic/latest/docs)
provider (`~> 0.1`, public beta):

- a service account, the identity the job acts as;
- a federation issuer for `https://token.actions.githubusercontent.com`;
- a federation rule that matches the token's audience (`https://api.anthropic.com`) and its `repository`, `ref` and `workflow_ref` claims, and mints tokens that last 3600 s;
- optionally the same rule in further workspaces.

## Use it

1. Authenticate the provider with an organization admin credential (a profile with the `org:admin`
   scope; see the provider's *Authentication* page), then:

   ```sh
   terraform init
   terraform apply \
     -var organization_id=<your-organization-uuid> \
     -var workspace_id=<wrkspc_...> \
     -var repository=<owner/name>
   ```

   The rule accepts only the `ref` (default `refs/heads/main`) and the `workflow_file`
   (default `.github/workflows/arkwarden.yml`) you give with `-var ref=...` and `-var workflow_file=...`.

2. In the repository, under *Settings > Secrets and variables > Actions > Variables*, set
   `ANTHROPIC_FEDERATION_RULE_ID` and `ANTHROPIC_ORGANIZATION_ID` to the two outputs. They are
   identifiers, not secrets.
3. Use the workflow in [docs/models.md](../../docs/models.md#keyless-anthropic-workload-identity-federation):
   `id-token: write` on the job, the two variables in `env:`, and no `ANTHROPIC_API_KEY`.

## Things to know

- The rule matches the repository by name. To stop a renamed or re-created repository from
  inheriting it, match `repository_id` (and `repository_owner_id`) instead of, or as well as, `repository`.
- The service account is made a member (`workspace_developer`) of every workspace the rule is
  enabled in; a rule enabled in a workspace without that membership mints no token.
- The rule also pins the workflow file (`workflow_ref`). A `pull_request_target` job runs on the
  default branch with the repository's own claims, even for a fork's pull request, so without the
  pin any such workflow could get a token. Never trigger the ArkWarden workflow on
  `pull_request_target`.
- The issuer, rule and service account have `deletion_protection` on by default, so
  `terraform destroy` refuses until you set it to `false` and apply that change.
- If your organization already trusts GitHub Actions as an issuer, import it
  (`terraform import anthropic_federation_issuer.github_actions <issuer id>`) instead of creating another.
- Claude Code ignores federation when `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or
  `CLAUDE_CODE_OAUTH_TOKEN` is set, so the action refuses to start a run that has both.
