# Supported models

<!-- GENERATED FILE — do not edit by hand. -->
<!-- Regenerate with `pnpm docs:models` after changing the model catalog. -->

ArkWarden resolves models through the curated alias registry in
`@arkwarden/models/catalog`. Users select a model by **alias slug**
(e.g. `anthropic/claude-opus`), which resolves to a concrete model id —
so version bumps happen in the catalog, not in every workflow file.

## How model selection works

The effective model for a run is resolved with this priority:

1. **`ARKWARDEN_MODEL` env var** — highest priority, an escape hatch that
   overrides everything (including Bedrock/Vertex routing). Accepts an alias
   slug or a raw specifier.
2. **Dispatch payload `model`** — set per-run by `workflow_dispatch` JSON.
3. **Action input `model:`** — the `with: model:` value in the workflow.
4. **Repo settings `model`** — the stored per-repo default.
5. **Auto-select** — when none of the above is set, the agent introspects
   which models the available API keys can actually route (`opencode models`)
   and picks the first match: a `preferred` alias if its provider key is
   present, otherwise the first routable alias in catalog order.

So: **providing only an API key (no model) gets you that provider's
`preferred` model**; specifying a model explicitly always wins.

Unknown slugs log a warning and fall through to auto-select. If a provider
key is present but the requested model is not routable with it, the run
fails loudly with the list of models the key can serve. If **no** key is
present at all, the run falls back to the free model `opencode/big-pickle`
so it still produces value. That model is served by OpenCode Zen, and the run
sends your Terraform and prompts to it under OpenCode's own terms. ArkWarden
does not pay for it or receive anything from it. To keep your code off it, set
your own provider key, or connect ArkWarden Cloud and use its managed models.

**Managed models.** Every ArkWarden Cloud plan with managed models runs Claude Opus
and Sonnet (latest) with no key. Organisations on the Business and Enterprise plans
can also set `model` to `openai/gpt-6.3-astra`, `openai/gpt-6.2-sol`,
`openai/gpt-6.1-terra`, `google/gemini-4-carbon`, `google/gemini-4-argon`,
`google/gemini-4-hydrogen`, `google/gemini-4-neon` or `google/gemini-4-neon-fast`,
again with no key. Those runs go through the ArkWarden managed proxy on the Claude
Code harness and keep the full model id; the Cloud decides, when the run starts,
whether the plan includes the model. With a provider key of your own these ids are
not special: they are unknown slugs, as above.

The organisation's inference zone applies to them. An Admin chooses where the
organisation's managed inference runs (the EU by default, or the US, Australia or
Japan), and a model is served only where it is hosted. When the zone does not serve
the model you named, the run stops before any model call with `This model is not
available in your organisation's inference zone.` (code `model_not_in_zone`). It is not
moved to another model or zone: choose a model the zone serves, or ask an Admin to
change the zone.

The free model is meant for public repositories. OpenCode says data sent to
Big Pickle during its free period may be used to improve the model
([OpenCode models](https://opencode.ai/docs/console/models/)). A **public
repository that is not connected to ArkWarden Cloud** uses it with no setting,
and the log says so. On a **private** repository (one whose visibility the event
does not state counts as private), or one connected to ArkWarden Cloud, it is
**opt-in**: set `allow_free_model: true` on the step. Without it, a Terraform
pull-request review runs without a model (the scanners' findings only, with a
note saying so), and any other run fails, naming the input. This covers every
way a run would land on a free model: a pinned model whose key is missing, a
free-tier organisation, a run with no model that auto-selects it, and a run that
names a free model itself.

### Agent harness routing

- `anthropic/*` models with Claude Code auth (`ANTHROPIC_API_KEY`,
  `CLAUDE_CODE_OAUTH_TOKEN`, or [workload identity federation](#keyless-anthropic-workload-identity-federation))
  run on the **Claude Code** harness.
- With both `ANTHROPIC_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN` set, Claude Code uses the API
  key. To run on the subscription token, remove the API key.
- A `CODEX_AUTH_JSON` sign-in that is refreshed during a run is not saved. If a later run cannot
  sign in, sign in again and update the secret, or use `OPENAI_API_KEY`.
- Every model on the managed route runs on the **Claude Code** harness, `openai/*` and
  `google/*` ones included: the managed gateway speaks the Anthropic Messages API. The model
  is named in full (`provider/model`) for the main agent, its subagents and the background
  model, and Claude-only request settings (effort, thinking, pre-release beta headers) are
  turned off for them.
- Everything else runs on the **OpenCode** harness.
- `ARKWARDEN_AGENT=claude|opencode` overrides the routing.

## Anthropic (`anthropic/`)

Env vars: `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`.

| Slug | Display name | Resolves to | Notes |
| ---- | ------------ | ----------- | ----- |
| `anthropic/claude-fable` | Claude Fable | `anthropic/claude-fable-5-2` | hidden — left out of auto-select and the pickers; an explicit request still resolves; review subagents run on `anthropic/claude-sonnet` |
| `anthropic/claude-opus` | Claude Opus | `anthropic/claude-opus-5-5` | **preferred** (auto-select pick); review subagents run on `anthropic/claude-sonnet` |
| `anthropic/claude-sonnet` | Claude Sonnet | `anthropic/claude-sonnet-5-5` | — |
| `anthropic/claude-haiku` | Claude Haiku | `anthropic/claude-haiku-5-5` | — |

## OpenAI (`openai/`)

Env vars: `OPENAI_API_KEY`. CLI-managed: `CODEX_AUTH_JSON`.

| Slug | Display name | Resolves to | Notes |
| ---- | ------------ | ----------- | ----- |
| `openai/gpt-astra` | GPT Astra | `openai/gpt-6.3-astra` | review subagents run on `openai/gpt-sol` |
| `openai/gpt-sol` | GPT Sol | `openai/gpt-6.2-sol` | **preferred** (auto-select pick) |
| `openai/gpt-terra` | GPT Terra | `openai/gpt-5.6-terra` | — |
| `openai/gpt-luna` | GPT Luna | `openai/gpt-6-luna` | — |
| `openai/gpt-pro` | GPT Pro | `openai/gpt-5.5-pro` | review subagents run on `openai/gpt-sol` |
| `openai/gpt` | GPT | `openai/gpt-5.5` | deprecated — resolves via `openai/gpt-sol` |
| `openai/gpt-mini` | GPT Mini | `openai/gpt-5.4-mini` | deprecated — resolves via `openai/gpt-luna` |
| `openai/gpt-5.4` | GPT 5.4 | `openai/gpt-5.4` | deprecated — resolves via `openai/gpt-sol` |
| `openai/o3` | O3 | `openai/o3` | deprecated — resolves via `openai/gpt-sol` |

## Google (`google/`)

Env vars: `GEMINI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`.

| Slug | Display name | Resolves to | Notes |
| ---- | ------------ | ----------- | ----- |
| `google/gemini-pro` | Gemini Pro | `google/gemini-4-carbon` | **preferred** (auto-select pick) |
| `google/gemini-flash` | Gemini Flash | `google/gemini-3.8-flash` | — |

## xAI (`xai/`)

Env vars: `XAI_API_KEY`.

| Slug | Display name | Resolves to | Notes |
| ---- | ------------ | ----------- | ----- |
| `xai/grok` | Grok | `xai/grok-4.7` | **preferred** (auto-select pick) |

## DeepSeek (`deepseek/`)

Env vars: `DEEPSEEK_API_KEY`.

| Slug | Display name | Resolves to | Notes |
| ---- | ------------ | ----------- | ----- |
| `deepseek/deepseek-pro` | DeepSeek Pro | `deepseek/deepseek-v4-pro` | **preferred** (auto-select pick) |
| `deepseek/deepseek-flash` | DeepSeek Flash | `deepseek/deepseek-flash` | — |

## Moonshot AI (`moonshotai/`)

Env vars: `MOONSHOT_API_KEY`.

| Slug | Display name | Resolves to | Notes |
| ---- | ------------ | ----------- | ----- |
| `moonshotai/kimi-k3` | Kimi K3 | `moonshotai/kimi-k3` | **preferred** (auto-select pick) |
| `moonshotai/kimi-k2` | Kimi K2 | `moonshotai/kimi-k2.7-code` | deprecated — resolves via `moonshotai/kimi-k3` |

## OpenCode (`opencode/`)

Env vars: `OPENCODE_API_KEY`.

| Slug | Display name | Resolves to | Notes |
| ---- | ------------ | ----------- | ----- |
| `opencode/big-pickle` | Big Pickle | `opencode/big-pickle` | **preferred** (auto-select pick); free — no API key required |
| `opencode/claude-fable` | Claude Fable | `opencode/claude-fable-5-2` | review subagents run on `opencode/claude-sonnet` |
| `opencode/claude-opus` | Claude Opus | `opencode/claude-opus-5-5` | deprecated — resolves via `opencode/claude-sonnet`; review subagents run on `opencode/claude-sonnet` |
| `opencode/claude-sonnet` | Claude Sonnet | `opencode/claude-sonnet-5-5` | — |
| `opencode/claude-haiku` | Claude Haiku | `opencode/claude-haiku-5-5` | — |
| `opencode/gpt-astra` | GPT Astra | `opencode/gpt-6.3-astra` | review subagents run on `opencode/gpt-sol` |
| `opencode/gpt-sol` | GPT Sol | `opencode/gpt-6.2-sol` | — |
| `opencode/gpt-terra` | GPT Terra | `opencode/gpt-5.6-terra` | — |
| `opencode/gpt-luna` | GPT Luna | `opencode/gpt-6-luna` | — |
| `opencode/gpt-pro` | GPT Pro | `opencode/gpt-5.5-pro` | review subagents run on `opencode/gpt-sol` |
| `opencode/gpt` | GPT | `opencode/gpt-5.5` | deprecated — resolves via `opencode/gpt-sol` |
| `opencode/gpt-mini` | GPT Mini | `opencode/gpt-5.4-mini` | deprecated — resolves via `opencode/gpt-luna` |
| `opencode/gpt-5.4` | GPT 5.4 | `opencode/gpt-5.4` | deprecated — resolves via `opencode/gpt-sol` |
| `opencode/gemini-pro` | Gemini Pro | `opencode/gemini-4-carbon` | — |
| `opencode/gemini-flash` | Gemini Flash | `opencode/gemini-3.8-flash` | — |
| `opencode/grok` | Grok | `opencode/grok-4.7` | — |
| `opencode/kimi-k3` | Kimi K3 | `opencode/kimi-k3.1-pro` | review subagents run on `opencode/kimi-k2` |
| `opencode/kimi-k2` | Kimi K2 | `opencode/kimi-k3` | — |
| `opencode/minimax-m3` | MiniMax M3 | `opencode/minimax-m3` | — |
| `opencode/minimax-m2.5` | MiniMax M2.5 | `opencode/minimax-m2.5` | — |
| `opencode/gpt-5-nano` | GPT Nano | `opencode/gpt-5-nano` | deprecated — resolves via `opencode/gpt-luna` |
| `opencode/mimo-v2-pro-free` | MiMo V2 Pro | `opencode/mimo-v2-pro-free` | free — no API key required; deprecated — resolves via `opencode/big-pickle` |
| `opencode/minimax-m2.5-free` | MiniMax M2.5 | `opencode/minimax-m2.5-free` | free — no API key required; hidden — left out of auto-select and the pickers; an explicit request still resolves; deprecated — resolves via `opencode/big-pickle` |

## Amazon Bedrock (`bedrock/`)

Env vars: `AWS_BEARER_TOKEN_BEDROCK`, `AWS_REGION`, `BEDROCK_MODEL_ID`.

| Slug | Display name | Resolves to | Notes |
| ---- | ------------ | ----------- | ----- |
| `bedrock/byok` | Amazon Bedrock | _(from env)_ | routing entry — model id read from env (see below) |

## Google Vertex AI (`vertex/`)

Env vars: `VERTEX_SERVICE_ACCOUNT_JSON`, `GOOGLE_CLOUD_PROJECT`, `VERTEX_LOCATION`, `VERTEX_MODEL_ID`.

| Slug | Display name | Resolves to | Notes |
| ---- | ------------ | ----------- | ----- |
| `vertex/byok` | Google Vertex AI | _(from env)_ | routing entry — model id read from env (see below) |

## OpenAI-compatible endpoint (`openai-compatible/`)

Env vars: `OPENAI_COMPATIBLE_BASE_URL`, `OPENAI_COMPATIBLE_API_KEY`, `OPENAI_COMPATIBLE_MODEL_ID`.

| Slug | Display name | Resolves to | Notes |
| ---- | ------------ | ----------- | ----- |
| `openai-compatible/byok` | OpenAI-compatible endpoint | _(from env)_ | routing entry — model id read from env (see below) |

## OpenRouter (`openrouter/`)

Env vars: `OPENROUTER_API_KEY`.

| Slug | Display name | Resolves to | Notes |
| ---- | ------------ | ----------- | ----- |
| `openrouter/claude-opus` | Claude Opus | `openrouter/anthropic/claude-opus-5.5` | **preferred** (auto-select pick); review subagents run on `openrouter/claude-sonnet` |
| `openrouter/claude-sonnet` | Claude Sonnet | `openrouter/anthropic/claude-sonnet-5.5` | — |
| `openrouter/claude-haiku` | Claude Haiku | `openrouter/anthropic/claude-haiku-5.5` | — |
| `openrouter/gpt-astra` | GPT Astra | `openrouter/openai/gpt-6.3-astra` | review subagents run on `openrouter/gpt-sol` |
| `openrouter/gpt-sol` | GPT Sol | `openrouter/openai/gpt-6.2-sol` | — |
| `openrouter/gpt-terra` | GPT Terra | `openrouter/openai/gpt-5.6-terra` | — |
| `openrouter/gpt-luna` | GPT Luna | `openrouter/openai/gpt-6-luna` | — |
| `openrouter/gpt-pro` | GPT Pro | `openrouter/openai/gpt-5.5-pro` | review subagents run on `openrouter/gpt-sol` |
| `openrouter/gpt` | GPT | `openrouter/openai/gpt-5.5` | deprecated — resolves via `openrouter/gpt-sol` |
| `openrouter/gpt-mini` | GPT Mini | `openrouter/openai/gpt-5.4-mini` | deprecated — resolves via `openrouter/gpt-luna` |
| `openrouter/gpt-5.4` | GPT 5.4 | `openrouter/openai/gpt-5.4` | deprecated — resolves via `openrouter/gpt-sol` |
| `openrouter/o4-mini` | O4 Mini | `openrouter/openai/o4-mini` | deprecated — resolves via `openrouter/gpt-luna` |
| `openrouter/gemini-pro` | Gemini Pro | `openrouter/google/gemini-4-carbon` | — |
| `openrouter/gemini-flash` | Gemini Flash | `openrouter/google/gemini-3.8-flash` | — |
| `openrouter/grok` | Grok | `openrouter/x-ai/grok-4.7` | — |
| `openrouter/deepseek-pro` | DeepSeek Pro | `openrouter/deepseek/deepseek-v4-pro-0813` | — |
| `openrouter/deepseek-flash` | DeepSeek Flash | `openrouter/deepseek/deepseek-v4.1-flash` | — |
| `openrouter/kimi-k3` | Kimi K3 | `openrouter/moonshotai/kimi-k3` | review subagents run on `openrouter/kimi-k2` |
| `openrouter/kimi-k2` | Kimi K2 | `openrouter/moonshotai/kimi-k2.7-code` | — |
| `openrouter/minimax-m3` | MiniMax M3 | `openrouter/minimax/minimax-m3` | — |
| `openrouter/minimax-m2.5` | MiniMax M2.5 | `openrouter/minimax/minimax-m2.5` | — |

## Vercel AI Gateway (`vercel/`)

Env vars: `AI_GATEWAY_API_KEY`.

| Slug | Display name | Resolves to | Notes |
| ---- | ------------ | ----------- | ----- |
| `vercel/claude-opus` | Claude Opus | `vercel/anthropic/claude-opus-5.5` | **preferred** (auto-select pick); review subagents run on `vercel/claude-sonnet` |
| `vercel/claude-sonnet` | Claude Sonnet | `vercel/anthropic/claude-sonnet-5.5` | — |
| `vercel/claude-haiku` | Claude Haiku | `vercel/anthropic/claude-haiku-5.5` | — |
| `vercel/gpt-astra` | GPT Astra | `vercel/openai/gpt-6.3-astra` | review subagents run on `vercel/gpt-sol` |
| `vercel/gpt-sol` | GPT Sol | `vercel/openai/gpt-6.2-sol` | — |
| `vercel/gpt-terra` | GPT Terra | `vercel/openai/gpt-5.6-terra` | — |
| `vercel/gpt-luna` | GPT Luna | `vercel/openai/gpt-6-luna` | — |
| `vercel/gemini-pro` | Gemini Pro | `vercel/google/gemini-4-carbon` | — |
| `vercel/gemini-flash` | Gemini Flash | `vercel/google/gemini-3.8-flash` | — |
| `vercel/deepseek-pro` | DeepSeek Pro | `vercel/deepseek/deepseek-v4-pro-0813` | — |
| `vercel/deepseek-flash` | DeepSeek Flash | `vercel/deepseek/deepseek-v4.1-flash` | — |
| `vercel/kimi-k3` | Kimi K3 | `vercel/moonshotai/kimi-k3` | — |

## Routing entries (Bedrock / Vertex)

`bedrock/byok` and `vertex/byok` are **routing** aliases: instead of a fixed
model id, they read the concrete id from a per-run env var —
`BEDROCK_MODEL_ID` (an AWS Bedrock model id, e.g.
`eu.anthropic.claude-opus-5-5`) or `VERTEX_MODEL_ID` (a Vertex Model Garden
id). Anthropic ids route to the Claude Code harness; everything else goes
through OpenCode's `amazon-bedrock` / `google-vertex` provider.

### Amazon Bedrock authentication

A Bedrock model authenticates with `AWS_BEARER_TOKEN_BEDROCK` (an Amazon Bedrock API key),
kept in a repository secret and set on the Action step with `AWS_REGION` and `BEDROCK_MODEL_ID`.
**Do not log in to AWS in the job that runs the agent.** The agent job holds no cloud
credentials, and a run fails at start if its environment carries `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_PROFILE` or `AWS_ROLE_ARN`, as a
`aws-actions/configure-aws-credentials` step would leave. Terraform's AWS role belongs to a
separate credentials job (see `examples/remediate-advanced.yml`).

```yaml
permissions:
  contents: read
steps:
  - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
  - uses: arkwarden-io/arkwarden-refactor@v0.2.25 # x-release-please-version
    env:
      AWS_BEARER_TOKEN_BEDROCK: ${{ secrets.AWS_BEARER_TOKEN_BEDROCK }}
      AWS_REGION: eu-west-2
      BEDROCK_MODEL_ID: eu.anthropic.claude-opus-5-5
```

The key's identity needs `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on the
model's inference profile and its underlying foundation models.

## Keyless Anthropic (workload identity federation)

To use Anthropic's API without a stored `ANTHROPIC_API_KEY`, register GitHub Actions as an
identity provider in your Anthropic organization and add a federation rule for your
repository. The job's OIDC token is then exchanged for a short-lived Anthropic access
token. [`examples/anthropic-federation`](https://github.com/arkwarden-io/arkwarden-refactor/tree/main/examples/anthropic-federation)
sets the organization side up with Terraform (the `anthropics/anthropic` provider); it outputs
the two ids below.

Set `ANTHROPIC_FEDERATION_RULE_ID` and `ANTHROPIC_ORGANIZATION_ID` as repository
**variables** (they are identifiers, not secrets), give the job `id-token: write`, and
leave `ANTHROPIC_API_KEY` out:

```yaml
jobs:
  arkwarden:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write # the job's OIDC token is what Anthropic exchanges
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: arkwarden-io/arkwarden-refactor@v0.2.25 # x-release-please-version
        env:
          ANTHROPIC_FEDERATION_RULE_ID: ${{ vars.ANTHROPIC_FEDERATION_RULE_ID }}
          ANTHROPIC_ORGANIZATION_ID: ${{ vars.ANTHROPIC_ORGANIZATION_ID }}
```

What the action does when both variables are set:

- It mints the job's GitHub OIDC token (audience `https://api.anthropic.com`) into a
  private file in the runner's temp directory and sets `ANTHROPIC_IDENTITY_TOKEN_FILE`
  to it. Claude Code reads that file and does the exchange itself.
- GitHub's token lasts about five minutes, so it replaces the file every two minutes and
  before each process it starts, for the whole run, then deletes it.
- It stops the run, before any model call, if `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or
  `CLAUDE_CODE_OAUTH_TOKEN` is also set (Claude Code ranks each of them above federation and
  would ignore it) or if the job lacks `id-token: write`.
- It does this only for a run that calls Anthropic through Claude Code: not on a model from
  another provider, and not on the managed model proxy, which brings its own token.
- The shell and `terraform plan` never see the file or the two variables, and the agent's
  file tools cannot read the file.

`ANTHROPIC_WORKSPACE_ID` (which workspace to use when a rule is enabled in several) and
`ANTHROPIC_SERVICE_ACCOUNT_ID` are optional and pass straight through to Claude Code.
To mint the token yourself, set
`ANTHROPIC_IDENTITY_TOKEN_FILE`; the action then leaves the file alone. See Anthropic's
[GitHub Actions federation guide](https://platform.claude.com/docs/en/manage-claude/wif-providers/github-actions).

