# Under the hood — tools

The MCP tools the agent calls during a run, and the command-line binaries they shell out to. For
using these tools from your IDE, see the [MCP server guide](https://terramend.dev/docs/mcp).

📖 **Full guide:** <https://terramend.dev/docs/tools>

Maintained on the Terramend docs site (the single source of truth). In-repo pointers for the
compliance/documentation tool family (until the site page catches up):

- `terraform_emit_evidence` — the backend-free evidence bundle (`terramend-evidence/v0.2`); signed
  with a detached Ed25519 `.sig` when `TERRAMEND_SIGNING_KEY` is set, verifiable offline with
  `terramend verify-evidence <bundle> <sig> <pubkey>`.
- `terraform_emit_vex` — the same assessment as CycloneDX 1.6 VEX
  (`compliance/terramend-vex.cdx.json`); honest statuses only (`exploitable` / `in_triage`, never
  `not_affected` for an unfired control); signed the same way.
- `terraform_module_docs` — evidence-backed module README on the Refactor flow (opt-in via the
  `docs` input): interface table parsed from the module's real variables/outputs, moved-address
  list, and the equivalence verdict — never hand-written prose. Writes are fenced to
  `modules/**/README.md` + `docs/terramend/**/*.md`.
