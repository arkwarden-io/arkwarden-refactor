// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Prompt rule for the review modes: the risks the `anthropics/anthropic` provider's own docs
 * list, which the scanners have no rules for. Argument names are the registry schema's (0.5.1).
 */
export const ANTHROPIC_PROVIDER_REVIEW_RULE = `### Anthropic Terraform provider (\`anthropics/anthropic\`)

When the diff touches \`anthropic_*\` resources or an \`anthropic\` provider block, also check these:

- an \`anthropic_beta_vault_credential\` whose \`auth\` block sets no write-only secret (\`static_bearer.token_wo\`, \`environment_variable.secret_value_wo\`, \`mcp_oauth.access_token_wo\`), or that carries the secret in another argument (\`metadata\`, \`display_name\`, a URL), which state keeps in plain text;
- a token inside an MCP server URL (\`mcp_servers[].url.url\` on an agent, \`mcp_server_url\` on a vault credential), as userinfo, a query parameter or a path segment. State holds the URL in plain text, so the token belongs in a vault credential;
- a secret passed to a \`*_wo\` argument or a provider block through a variable without \`ephemeral = true\`: a saved plan keeps it;
- an organisation-level resource (workspace, service account, federation issuer or rule) in a root with no committed \`.terraform.lock.hcl\`.

Never quote a token or secret value in a comment: name the file and line, and say it must be rotated.`;
