# Action inputs & outputs

<!-- GENERATED FILE — do not edit by hand. -->
<!-- Regenerate with `pnpm docs:inputs` after changing action.yml. -->

The complete reference for [`action.yml`](../action.yml), generated from the manifest
itself so it can't drift. All Terraform inputs are optional; defaults are applied at the
consumer so "unset" stays distinguishable from an explicit value.

## Inputs

| Input | Required | Default | Description |
| ----- | :------: | ------- | ----------- |
| `prompt` | **yes** | — | Prompt to send to the agent (string or JSON payload) |
| `timeout` | no | — | Maximum run duration (e.g., 10m, 1h30m). Default: 1h |
| `model` | no | — | Model to use (e.g., anthropic/claude-opus). Overrides repo settings. |
| `mode` | no | — | Pin the run to a specific mode (e.g. 'Remediate') instead of letting the agent choose from the prompt. Case-insensitive; unknown values fall back to agent selection. Recommended for deterministic CI. |
| `cwd` | no | — | Working directory for the agent (defaults to GITHUB_WORKSPACE) |
| `push` | no | — | Git push permission: disabled (read-only), restricted (push feature branches only — blocks pushes to the default branch, branch deletion, and tag pushes), or enabled (full push access). Default: restricted (safe by default; opt into 'enabled' only when a run must push to protected refs). |
| `shell` | no | — | Shell permission: disabled, restricted (filters secrets from env vars), or enabled. Public repos default to restricted for security; private repos default to enabled. |
| `output_schema` | no | — | JSON Schema (draft-07) for structured output validation. When provided, the action output becomes required and must conform to this schema. |
| `scan_scope` | no | — | Terraform remediation: 'full' scans the whole workspace; 'diff' limits concerns to Terraform files changed vs the base branch. Default: full. |
| `severity_threshold` | no | — | Terraform remediation: minimum concern severity to act on (critical\|high\|medium\|low\|info). Default: low. |
| `grouping` | no | — | Terraform remediation: how concerns are grouped into PRs by default. 'file' (default) opens one PR per file (smaller blast radius); 'rule' groups a rule's concerns across all files into one PR (best for sweeping, low-risk fixes). A per-scan group_by still overrides this. |
| `max_prs` | no | — | Terraform remediation: maximum remediation PRs to open per run. Default: 1. |
| `pr_concurrent_limit` | no | — | Terraform remediation: maximum simultaneously-open Terramend remediation PRs (counts open `remediate/*` PRs across runs). New PRs are held back once this many are open, so a first scan on a messy repo can't flood you. Default: 10. Set 0 to disable. |
| `pr_hourly_limit` | no | — | Terraform remediation: maximum remediation PRs opened per rolling hour, across runs. Rate-limits PR-creation velocity. Default: 0 (disabled). |
| `allowed_paths` | no | — | Terraform remediation: comma-separated globs the agent may modify. Default: **/*.tf,**/*.tfvars. |
| `base_branch` | no | — | Branch the remediation/generation PR targets. Default: the repository's default branch (main, or master). Set this to pin a specific base (e.g. a release branch) regardless of where the run is dispatched. |
| `allow_replace` | no | — | Terraform remediation: comma-separated resource addresses (or globs, or '*'/'all') allowed to be destroyed/replaced. By default a fix that terraform_plan shows would delete/replace a stateful resource (RDS, S3, EBS, a SQL database, …) is blocked at push to prevent data loss. Requires cloud credentials for the plan to run. |
| `protected_paths` | no | — | Terraform remediation: comma-separated globs the fixer must NEVER auto-modify (e.g. prod state, data-store modules). A push that touched any matching file is blocked — the inverse of allowed_paths. Default: none. |
| `autonomy_threshold` | no | — | Terraform remediation: minimum severity at which a SECURITY finding is escalated to human review (needs-human label) rather than auto-fixed (critical\|high\|medium\|low\|info). A high blast radius always escalates. Default: high. |
| `required_controls` | no | — | Compliance gate: comma- or newline-separated list of crosswalk controls that MUST stay clean — any open finding mapping to one fails `findings-gate` regardless of severity (binds the compliance crosswalk to the gate; a CISO's 'these controls are mandatory' policy). Each entry matches a framework ('Cyber Essentials'), a control ('Secure Configuration' or 'Cyber Essentials\|Secure Configuration'), or a defect theme ('encryption-at-rest'), case-insensitively. Also settable in .terramend.yml (input wins). Default: none (disabled). |
| `gitleaks` | no | — | Terraform remediation: set 'true' to run the external gitleaks binary as an additional secret scanner on top of the built-in detectors before pushing. Opt-in and best-effort — if gitleaks isn't installed the built-in scanner is still enforced. Default: false. |
| `cost_increase_block_usd` | no | — | Terraform remediation: monthly USD increase at/above which a fix is escalated to human review (needs-human label) when infracost runs. Default: unset (no cost escalation). |
| `module_catalogue` | no | — | Terraform remediation/generation: newline- or comma-separated list of approved modules the agent should PREFER over raw resources, each '[name=]<source>[ <version>]' — a public registry module (e.g. 'terraform-aws-modules/vpc/aws ~> 5.0'), a private git module library (e.g. 'git::https://github.com/acme/tf-modules.git//aws/s3?ref=s3-v0.1.2'), or a local/house module path (e.g. './modules/networking'). Surfaced via the list_modules tool (which also auto-discovers house modules already used in the repo). Default: none. |
| `terratest` | no | — | Terraform generation: set 'true' to scaffold a Go Terratest smoke test + a native *.tftest.hcl test when generating a reusable module (via the scaffold_terratest tool). Both plan the module directly (no examples/ fixture). Opt-in and plan-only (never applies). Enabling it widens allowed_paths to permit the test files. Default: false. |
| `terraform_mcp` | no | — | Terraform remediation/generation: set 'true' to give the agent live Terraform Registry knowledge (current module versions, provider argument shapes) via HashiCorp's terraform-mcp-server, run as a version-pinned Docker image with the read-only registry toolset only. Requires docker on the runner; degrades green with a log note when absent. Default: false. |
| `tools_enabled` | no | — | Terraform remediation/generation: one declarative allow/deny list for the external tool toolchain, comma- or newline-separated. Each token names a tool (terraform, tflint, trivy, checkov, infracost, gitleaks, conftest, terratest, terraform_mcp); prefix '-' to disable one (e.g. '-trivy'). Use the base words 'all' (enable every tool) or 'none' (enable nothing but what you then add). Non-permissively-licensed tools (tflint, terraform_mcp) are OFF by default and only run when you name them here — naming one is the explicit, licence-aware opt-in (terraform itself is the required substrate and always runs). Composes with the dedicated booleans (gitleaks/terratest/terraform_mcp). Default: unset (permissive tools on, non-permissive tools off). |
| `module_fetch_token` | no | — | Terraform remediation/generation: a scoped token (PAT / GitHub App / fine-grained) used ONLY to fetch private cross-repo Terraform modules referenced as 'git::https://github.com/<org>/<repo>.git//...' during 'terraform init'/'plan'. The job token is single-repo, so a module in another org repo (the ExampleEstate shape) can't otherwise be fetched. Injected per-subprocess via GIT_CONFIG_* (never written to disk, never the action's own git). Pass a secret — do not hardcode. Default: unset (public/registry/local modules need no token). |
| `review_instructions` | no | — | Review modes: org-specific review policy appended to the Review/IncrementalReview guidance (IncrementalReview inherits Review's). Inline text — use a YAML block scalar (\|) for multi-line policy. Composes with (does not replace) repo-level mode instructions from Terramend settings. Default: none. |
| `fp_filtering_instructions` | no | — | Review modes: org-specific false-positive precedents appended to the built-in Finding precedents (e.g. 'we terminate TLS at the ALB — don't flag plain HTTP on target groups'). Travels verbatim into every adversarial-verification dispatch. Inline text; use a YAML block scalar (\|) for multi-line. Default: none. |
| `api_token` | no | — | Terramend Cloud org token (tmnd_...) with the report:write scope. When set, the run's findings/posture are POSTed to Terramend Cloud after a successful run so the dashboard reflects this repo — the 'org token' connection path (the GitHub App path is tokenless and reports separately). Omit to run as pure OSS: results stay in CI. Pass a secret (e.g. secrets.TERRAMEND_API_TOKEN); never hardcode. |
| `token` | no | `${{ github.token }}` | GitHub-provided token with job-scoped permissions. Do not set this unless you know what you are doing. |

## Outputs

| Output | Description |
| ------ | ----------- |
| `result` | It's set when the prompt explicitly requests it and is required when output_schema is provided; use it to capture actionable output for the next workflow step. |
| `findings-count` | Number of concerns the deterministic Terraform scan reported (post scope/severity filtering). Unset when no scan ran this run; '0' when the scan came back clean — so a workflow gate can tell 'clean' from 'not scanned'. |
| `findings-new-count` | Number of concerns that are NEW relative to a committed `.terramend.baseline.json` (or all active concerns when no baseline file exists). Use it to gate a PR on new findings only — never on the pre-existing backlog. Unset when no scan ran. |
| `findings-required-count` | Number of open findings mapping to a control named in `required_controls` (these fail the gate regardless of severity). '0' when none/disabled; unset when no scan ran. |
| `findings-gate` | 'pass' or 'fail' for the gate: 'fail' when any NEW finding (vs the baseline) is high or critical, OR any open finding maps to a `required_controls` control (any severity); else 'pass'. A workflow can fail the job on this without flooding on a messy first scan. Unset when no scan ran. |
| `findings-sarif-path` | Absolute path to the SARIF 2.1.0 file with the scan's reported concerns (terramend.sarif in the workspace) — upload it with github/codeql-action/upload-sarif or actions/upload-artifact. Unset when no scan ran. |

