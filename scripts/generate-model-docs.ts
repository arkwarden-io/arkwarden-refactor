/**
 * Generates `docs/models.md` from the alias registry in
 * `@arkwarden/models/catalog`, so the supported-model list in docs can
 * never drift from the code: the catalog is the single source of truth and the
 * doc is a render of it.
 *
 * - regenerate: `pnpm docs:models` (or `node scripts/generate-model-docs.ts`)
 * - drift guard: `test/modelDocs.test.ts` re-renders and compares against the
 *   committed file, so CI fails when the catalog changes without a re-render.
 *
 * The renderer is exported (not just the CLI side effect) so the drift test
 * exercises the exact same code path that wrote the file.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type ModelAlias, modelAliases, providers } from "@arkwarden/models/catalog";
import { tableCell } from "#app/utils/markdownTable";

/** The version the examples name. The release PR bumps package.json and the marked lines together. */
const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

/**
 * the model the docs use as their worked example: the Anthropic alias the
 * catalog marks `preferred` (what auto-select picks), so the example is always
 * a current default and never a retired or hidden model.
 */
function exampleAnthropicAlias(): ModelAlias {
  const alias = modelAliases.find((a) => a.provider === "anthropic" && a.preferred);
  if (!alias) throw new Error("the catalog has no preferred anthropic alias to use as the example");
  return alias;
}

function aliasNotes(alias: ModelAlias): string {
  const notes: string[] = [];
  if (alias.preferred) notes.push("**preferred** (auto-select pick)");
  if (alias.isFree) notes.push("free — no API key required");
  if (alias.hidden)
    notes.push(
      "hidden — left out of auto-select and the pickers; an explicit request still resolves",
    );
  if (alias.fallback) notes.push(`deprecated — resolves via \`${alias.fallback}\``);
  if (alias.routing) notes.push(`routing entry — model id read from env (see below)`);
  if (alias.subagentModel) notes.push(`review subagents run on \`${alias.subagentModel}\``);
  return notes.join("; ");
}

function aliasRows(providerKey: string): string[] {
  return modelAliases
    .filter((a) => a.provider === providerKey)
    .map((a) =>
      [
        "",
        `\`${a.slug}\``,
        tableCell(a.displayName),
        a.routing ? "_(from env)_" : `\`${a.resolve}\``,
        tableCell(aliasNotes(a)) || "—",
        "",
      ]
        .join(" | ")
        .trim(),
    );
}

export function renderModelDocs(): string {
  const example = exampleAnthropicAlias();
  // the bare Anthropic id (`claude-opus-5-5`) behind the example slug
  const exampleModelId = example.resolve.slice(example.resolve.indexOf("/") + 1);
  const lines: string[] = [];
  lines.push("# Supported models");
  lines.push("");
  lines.push("<!-- GENERATED FILE — do not edit by hand. -->");
  lines.push("<!-- Regenerate with `pnpm docs:models` after changing the model catalog. -->");
  lines.push("");
  lines.push(
    "ArkWarden resolves models through the curated alias registry in",
    "`@arkwarden/models/catalog`. Users select a model by **alias slug**",
    `(e.g. \`${example.slug}\`), which resolves to a concrete model id —`,
    "so version bumps happen in the catalog, not in every workflow file.",
  );
  lines.push("");
  lines.push("## How model selection works");
  lines.push("");
  lines.push("The effective model for a run is resolved with this priority:");
  lines.push("");
  lines.push("1. **`ARKWARDEN_MODEL` env var** — highest priority, an escape hatch that");
  lines.push("   overrides everything (including Bedrock/Vertex routing). Accepts an alias");
  lines.push("   slug or a raw specifier.");
  lines.push("2. **Dispatch payload `model`** — set per-run by `workflow_dispatch` JSON.");
  lines.push("3. **Action input `model:`** — the `with: model:` value in the workflow.");
  lines.push("4. **Repo settings `model`** — the stored per-repo default.");
  lines.push("5. **Auto-select** — when none of the above is set, the agent introspects");
  lines.push("   which models the available API keys can actually route (`opencode models`)");
  lines.push("   and picks the first match: a `preferred` alias if its provider key is");
  lines.push("   present, otherwise the first routable alias in catalog order.");
  lines.push("");
  lines.push("So: **providing only an API key (no model) gets you that provider's");
  lines.push("`preferred` model**; specifying a model explicitly always wins.");
  lines.push("");
  lines.push("Unknown slugs log a warning and fall through to auto-select. If a provider");
  lines.push("key is present but the requested model is not routable with it, the run");
  lines.push("fails loudly with the list of models the key can serve. If **no** key is");
  lines.push("present at all, the run falls back to the free model `opencode/big-pickle`");
  lines.push("so it still produces value. That model is served by OpenCode Zen, and the run");
  lines.push("sends your Terraform and prompts to it under OpenCode's own terms. ArkWarden");
  lines.push("does not pay for it or receive anything from it. To keep your code off it, set");
  lines.push("your own provider key, or connect ArkWarden Cloud and use its managed models.");
  lines.push("");
  lines.push("**Managed models.** Every ArkWarden Cloud plan with managed models runs Claude Opus");
  lines.push("and Sonnet (latest) with no key. Organisations on the Business and Enterprise plans");
  lines.push("can also set `model` to `openai/gpt-6.3-astra`, `openai/gpt-6.2-sol`,");
  lines.push("`openai/gpt-6.1-terra`, `google/gemini-4-carbon`, `google/gemini-4-argon`,");
  lines.push("`google/gemini-4-hydrogen`, `google/gemini-4-neon` or `google/gemini-4-neon-fast`,");
  lines.push("again with no key. Those runs go through the ArkWarden managed proxy on the Claude");
  lines.push("Code harness and keep the full model id; the Cloud decides, when the run starts,");
  lines.push("whether the plan includes the model. With a provider key of your own these ids are");
  lines.push("not special: they are unknown slugs, as above.");
  lines.push("");
  lines.push("The organisation's inference zone applies to them. An Admin chooses where the");
  lines.push("organisation's managed inference runs (the EU by default, or the US, Australia or");
  lines.push("Japan), and a model is served only where it is hosted. When the zone does not serve");
  lines.push("the model you named, the run stops before any model call with `This model is not");
  lines.push(
    "available in your organisation's inference zone.` (code `model_not_in_zone`). It is not",
  );
  lines.push("moved to another model or zone: choose a model the zone serves, or ask an Admin to");
  lines.push("change the zone.");
  lines.push("");
  lines.push("The free model is meant for public repositories. OpenCode says data sent to");
  lines.push("Big Pickle during its free period may be used to improve the model");
  lines.push("([OpenCode models](https://opencode.ai/docs/console/models/)). A **public");
  lines.push("repository that is not connected to ArkWarden Cloud** uses it with no setting,");
  lines.push("and the log says so. On a **private** repository (one whose visibility the event");
  lines.push("does not state counts as private), or one connected to ArkWarden Cloud, it is");
  lines.push("**opt-in**: set `allow_free_model: true` on the step. Without it, a Terraform");
  lines.push("pull-request review runs without a model (the scanners' findings only, with a");
  lines.push("note saying so), and any other run fails, naming the input. This covers every");
  lines.push("way a run would land on a free model: a pinned model whose key is missing, a");
  lines.push("free-tier organisation, a run with no model that auto-selects it, and a run that");
  lines.push("names a free model itself.");
  lines.push("");
  lines.push("### Agent harness routing");
  lines.push("");
  lines.push("- `anthropic/*` models with Claude Code auth (`ANTHROPIC_API_KEY`,");
  lines.push(
    "  `CLAUDE_CODE_OAUTH_TOKEN`, or [workload identity federation](#keyless-anthropic-workload-identity-federation))",
  );
  lines.push("  run on the **Claude Code** harness.");
  lines.push(
    "- With both `ANTHROPIC_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN` set, Claude Code uses the API",
  );
  lines.push("  key. To run on the subscription token, remove the API key.");
  lines.push(
    "- A `CODEX_AUTH_JSON` sign-in that is refreshed during a run is not saved. If a later run cannot",
  );
  lines.push("  sign in, sign in again and update the secret, or use `OPENAI_API_KEY`.");
  lines.push(
    "- Every model on the managed route runs on the **Claude Code** harness, `openai/*` and",
  );
  lines.push(
    "  `google/*` ones included: the managed gateway speaks the Anthropic Messages API. The model",
  );
  lines.push(
    "  is named in full (`provider/model`) for the main agent, its subagents and the background",
  );
  lines.push(
    "  model, and Claude-only request settings (effort, thinking, pre-release beta headers) are",
  );
  lines.push("  turned off for them.");
  lines.push("- Everything else runs on the **OpenCode** harness.");
  lines.push("- `ARKWARDEN_AGENT=claude|opencode` overrides the routing.");
  lines.push("");

  for (const [key, config] of Object.entries(providers)) {
    lines.push(`## ${config.displayName} (\`${key}/\`)`);
    lines.push("");
    const envBits: string[] = [];
    if (config.envVars.length > 0) {
      envBits.push(`Env vars: ${config.envVars.map((v) => `\`${v}\``).join(", ")}.`);
    }
    if (config.managedCredentials?.length) {
      envBits.push(`CLI-managed: ${config.managedCredentials.map((v) => `\`${v}\``).join(", ")}.`);
    }
    if (envBits.length === 0) envBits.push("No credentials required.");
    lines.push(envBits.join(" "));
    lines.push("");
    lines.push("| Slug | Display name | Resolves to | Notes |");
    lines.push("| ---- | ------------ | ----------- | ----- |");
    lines.push(...aliasRows(key));
    lines.push("");
  }

  lines.push("## Routing entries (Bedrock / Vertex)");
  lines.push("");
  lines.push("`bedrock/byok` and `vertex/byok` are **routing** aliases: instead of a fixed");
  lines.push("model id, they read the concrete id from a per-run env var —");
  lines.push("`BEDROCK_MODEL_ID` (an AWS Bedrock model id, e.g.");
  lines.push(`\`eu.anthropic.${exampleModelId}\`) or \`VERTEX_MODEL_ID\` (a Vertex Model Garden`);
  lines.push("id). Anthropic ids route to the Claude Code harness; everything else goes");
  lines.push("through OpenCode's `amazon-bedrock` / `google-vertex` provider.");
  lines.push("");

  lines.push("### Amazon Bedrock authentication");
  lines.push("");
  lines.push(
    "A Bedrock model authenticates with `AWS_BEARER_TOKEN_BEDROCK` (an Amazon Bedrock API key),",
  );
  lines.push(
    "kept in a repository secret and set on the Action step with `AWS_REGION` and `BEDROCK_MODEL_ID`.",
  );
  lines.push(
    "**Do not log in to AWS in the job that runs the agent.** The agent job holds no cloud",
  );
  lines.push(
    "credentials, and a run fails at start if its environment carries `AWS_ACCESS_KEY_ID`,",
  );
  lines.push("`AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_PROFILE` or `AWS_ROLE_ARN`, as a");
  lines.push(
    "`aws-actions/configure-aws-credentials` step would leave. Terraform's AWS role belongs to a",
  );
  lines.push("separate credentials job (see `examples/remediate-advanced.yml`).");
  lines.push("");
  lines.push("```yaml");
  lines.push("permissions:");
  lines.push("  contents: read");
  lines.push("steps:");
  lines.push("  - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1");
  lines.push(`  - uses: arkwarden-io/arkwarden-refactor@v${version} # x-release-please-version`);
  lines.push("    env:");
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression in the generated YAML
  lines.push("      AWS_BEARER_TOKEN_BEDROCK: ${{ secrets.AWS_BEARER_TOKEN_BEDROCK }}");
  lines.push("      AWS_REGION: eu-west-2");
  lines.push(`      BEDROCK_MODEL_ID: eu.anthropic.${exampleModelId}`);
  lines.push("```");
  lines.push("");
  lines.push(
    "The key's identity needs `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on the",
  );
  lines.push("model's inference profile and its underlying foundation models.");
  lines.push("");
  lines.push("## Keyless Anthropic (workload identity federation)");
  lines.push("");
  lines.push(
    "To use Anthropic's API without a stored `ANTHROPIC_API_KEY`, register GitHub Actions as an",
  );
  lines.push("identity provider in your Anthropic organization and add a federation rule for your");
  lines.push(
    "repository. The job's OIDC token is then exchanged for a short-lived Anthropic access",
  );
  lines.push(
    "token. [`examples/anthropic-federation`](https://github.com/arkwarden-io/arkwarden-refactor/tree/main/examples/anthropic-federation)",
  );
  lines.push(
    "sets the organization side up with Terraform (the `anthropics/anthropic` provider); it outputs",
  );
  lines.push("the two ids below.");
  lines.push("");
  lines.push("Set `ANTHROPIC_FEDERATION_RULE_ID` and `ANTHROPIC_ORGANIZATION_ID` as repository");
  lines.push(
    "**variables** (they are identifiers, not secrets), give the job `id-token: write`, and",
  );
  lines.push("leave `ANTHROPIC_API_KEY` out:");
  lines.push("");
  lines.push("```yaml");
  lines.push("jobs:");
  lines.push("  arkwarden:");
  lines.push("    runs-on: ubuntu-latest");
  lines.push("    permissions:");
  lines.push("      contents: read");
  lines.push("      id-token: write # the job's OIDC token is what Anthropic exchanges");
  lines.push("    steps:");
  lines.push("      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1");
  lines.push(
    `      - uses: arkwarden-io/arkwarden-refactor@v${version} # x-release-please-version`,
  );
  lines.push("        env:");
  lines.push(`          ANTHROPIC_FEDERATION_RULE_ID: \${{ vars.ANTHROPIC_FEDERATION_RULE_ID }}`);
  lines.push(`          ANTHROPIC_ORGANIZATION_ID: \${{ vars.ANTHROPIC_ORGANIZATION_ID }}`);
  lines.push("```");
  lines.push("");
  lines.push("What the action does when both variables are set:");
  lines.push("");
  lines.push(
    "- It mints the job's GitHub OIDC token (audience `https://api.anthropic.com`) into a",
  );
  lines.push(
    "  private file in the runner's temp directory and sets `ANTHROPIC_IDENTITY_TOKEN_FILE`",
  );
  lines.push("  to it. Claude Code reads that file and does the exchange itself.");
  lines.push(
    "- GitHub's token lasts about five minutes, so it replaces the file every two minutes and",
  );
  lines.push("  before each process it starts, for the whole run, then deletes it.");
  lines.push(
    "- It stops the run, before any model call, if `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or",
  );
  lines.push(
    "  `CLAUDE_CODE_OAUTH_TOKEN` is also set (Claude Code ranks each of them above federation and",
  );
  lines.push("  would ignore it) or if the job lacks `id-token: write`.");
  lines.push(
    "- It does this only for a run that calls Anthropic through Claude Code: not on a model from",
  );
  lines.push("  another provider, and not on the managed model proxy, which brings its own token.");
  lines.push(
    "- The shell and `terraform plan` never see the file or the two variables, and the agent's",
  );
  lines.push("  file tools cannot read the file.");
  lines.push("");
  lines.push(
    "`ANTHROPIC_WORKSPACE_ID` (which workspace to use when a rule is enabled in several) and",
  );
  lines.push(
    "`ANTHROPIC_SERVICE_ACCOUNT_ID` are optional and pass straight through to Claude Code.",
  );
  lines.push("To mint the token yourself, set");
  lines.push(
    "`ANTHROPIC_IDENTITY_TOKEN_FILE`; the action then leaves the file alone. See Anthropic's",
  );
  lines.push(
    "[GitHub Actions federation guide](https://platform.claude.com/docs/en/manage-claude/wif-providers/github-actions).",
  );
  lines.push("");

  return `${lines.join("\n")}\n`;
}

// pathToFileURL (not a `file://${argv[1]}` template) so the check also works
// on Windows, where argv[1] is a backslashed path with a drive letter.
const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const outPath = join(scriptDir, "..", "docs", "models.md");
  writeFileSync(outPath, renderModelDocs());
  process.stdout.write(`wrote ${outPath}\n`);
}
