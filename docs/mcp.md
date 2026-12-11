# ArkWarden MCP server (IDE integration)

`arkwarden-refactor mcp` runs a **local, read-only MCP server over stdio** that exposes ArkWarden's Terraform
intelligence to any MCP client (Claude Code, Cursor, Windsurf). It holds no cloud or GitHub
credentials — it can't push, comment, or open PRs.

By default the workspace is treated as **untrusted**: only static scanners run, and `terraform init`,
`validate` and `plan` (which load the providers the tree names and evaluate `data "external"`) do not,
so pointing it at a cloned third-party repo or a PR branch executes nothing from that repo. Start it
with `--trust-tree` for your own code; `terraform_plan` then runs `init` and `plan` directly on your
machine with the cloud and Terraform credentials found in the server's environment. That is the local
server only: in a GitHub Action run `terraform_plan` never runs terraform (the agent job holds no cloud
credentials) and reads a plan bundle a separate credentials job took.

📖 **Full guide:** <https://arkwarden.io/docs/mcp>

Maintained on the ArkWarden docs site (the single source of truth).
