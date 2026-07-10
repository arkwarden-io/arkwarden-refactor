/**
 * Generates `docs/security-model.md` from the SOURCE that enforces it, so the
 * buyer-facing guardrail reference can never drift from the code:
 *
 *   - the path allow-lists (DEFAULT_ALLOWED_PATHS / TERRATEST_ALLOWED_PATHS /
 *     DOCS_ALLOWED_PATHS) and the guarded-modes list come straight from
 *     `src/mcp/guardrails.ts`;
 *   - the prose renders the hard-fail gates that file implements (secret scan,
 *     stateful-destroy block, equivalence hard-fail, PR caps).
 *
 * - regenerate: `pnpm docs:security` (or `node scripts/generate-security-docs.ts`)
 * - drift guard: `test/securityDocs.test.ts` re-renders and compares against
 *   the committed file, so CI fails when guardrails.ts changes without a
 *   re-render (the same pattern as generate-input-docs.ts).
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_ALLOWED_PATHS,
  DOCS_ALLOWED_PATHS,
  GUARDED_MODE_NAMES,
  TERRATEST_ALLOWED_PATHS,
} from "#app/mcp/guardrails";

const scriptDir = dirname(fileURLToPath(import.meta.url));

const globs = (list: readonly string[]): string => list.map((g) => `\`${g}\``).join(", ");

export function renderSecurityModelDoc(): string {
  const lines: string[] = [];
  lines.push("# Security model");
  lines.push("");
  lines.push("<!-- GENERATED FILE — do not edit by hand. -->");
  lines.push(
    "<!-- Regenerate with `pnpm docs:security` after changing src/mcp/guardrails.ts. -->",
  );
  lines.push("");
  lines.push(
    "The code-level guardrails and the trust / data-privacy story — what happens to your code and who's in",
    "control. For vulnerability reporting and supported versions, see [SECURITY.md](../SECURITY.md).",
  );
  lines.push("");
  lines.push("📖 **Full guide:** <https://terramend.dev/docs/security-model>");
  lines.push("");
  lines.push(
    "> This page is generated from source by `pnpm docs:security` (see",
    "> `scripts/generate-security-docs.ts`). Edit the code, not this file — CI fails if it drifts.",
  );
  lines.push("");
  lines.push("## No cloud credentials, ever");
  lines.push("");
  lines.push(
    "Terramend never holds cloud credentials. The optional plan gate authenticates via **GitHub OIDC** to a",
    "least-privilege, plan-only role you control; nothing is persisted between runs. Unlike a platform that",
    "stores third-party connections on your behalf, there is no credential store to breach — the runner",
    "assumes a short-lived, federated role and discards it when the job ends.",
  );
  lines.push("");
  lines.push(
    "LLM access is **bring-your-own-key (BYOK)**: you supply your own key pointed at an approved endpoint",
    "where data residency matters. Nothing leaves your runner that you didn't configure.",
  );
  lines.push("");
  lines.push("## Terraform-write guardrails (enforced in code)");
  lines.push("");
  lines.push(
    `These modes may write Terraform and open PRs — ${GUARDED_MODE_NAMES.join(", ")}. Every other mode is`,
    "unaffected. All limits below fail **closed** at push time; they are code, not prompt text.",
  );
  lines.push("");
  lines.push("- **Path allow-list.** Writes are restricted to Terraform sources only:");
  lines.push(`  ${globs(DEFAULT_ALLOWED_PATHS)}.`);
  lines.push(
    "  - With the `terratest` input enabled, the allow-list also permits the Terratest scaffold:",
  );
  lines.push(`    ${globs(TERRATEST_ALLOWED_PATHS)}.`);
  lines.push(
    "  - With the `docs` input enabled, the allow-list also permits documentation:",
  );
  lines.push(`    ${globs(DOCS_ALLOWED_PATHS)}.`);
  lines.push(
    "- **No inlined secrets.** A fix that would write a secret literal into Terraform is rejected.",
  );
  lines.push(
    "- **No stateful destroy.** A change that would destroy/replace stateful data is blocked (the plan",
    "  gate, when creds are present, backs this with a real plan).",
  );
  lines.push(
    "- **Never auto-merges.** A human always reviews; Terramend only ever opens a PR.",
  );
  lines.push(
    "- **Equivalence hard-fail (Refactor / config-preserving dependency bumps).** A refactor that cannot",
    "  prove behaviour-preservation — same resource set, identical arguments, every relocated address",
    "  covered by a `moved {}` block, `validate` + `fmt` clean — must not reach a human. The gate refuses",
    "  rather than warns.",
  );
  lines.push("- **PR caps.** Concurrency and hourly limits bound how many PRs a run may open.");
  lines.push("");
  lines.push("## Signed evidence");
  lines.push("");
  lines.push(
    "The compliance artefacts (`terraform_emit_evidence`, `terraform_emit_vex`) are signed with a detached",
    "**Ed25519** signature when `TERRAMEND_SIGNING_KEY` is configured, and verifiable offline with",
    "`terramend verify-evidence <bundle> <sig> <pubkey>`. No key ⇒ the artefact records an explicit",
    '`"signature": null` — honesty over theatre. The key never appears in logs or subprocess',
    "environments (it matches the sensitive-name redaction and the default-deny env filter).",
  );
  lines.push("");
  lines.push("### Keyless (Sigstore) attestation — second tier");
  lines.push("");
  lines.push(
    "In GitHub Actions, set `TERRAMEND_KEYLESS_SIGNING=true` to ALSO emit a keyless Sigstore attestation",
    "(`<artefact>.sigstore.json`) beside each evidence/VEX file. It signs an in-toto v1 statement — whose",
    "subject is the artefact by sha256 digest — with the workflow's ephemeral GitHub Actions OIDC identity:",
    "Fulcio issues a short-lived cert bound to *this repo + workflow + run*, and the event is recorded in the",
    "public **Rekor** transparency log. There is no key to distribute — a verifier checks the CERTIFICATE",
    "IDENTITY (the workflow SAN + the GitHub OIDC issuer), not a pinned fingerprint. It reuses the same OIDC",
    "identity Terramend already mints tokens with, so **no extra workflow permission is needed beyond the",
    "`id-token: write` Terramend already requires**. Best-effort: a Fulcio/Rekor outage logs and leaves the",
    "deterministic bundle (+ Ed25519 `.sig`) intact — it never blocks emitting evidence. Verify it with the",
    "Cloud MCP server's `terramend_verify_keyless` tool.",
  );
  lines.push("");
  lines.push("## Policy-as-code");
  lines.push("");
  lines.push(
    "The optional `policy_check` gate shells out to **conftest** (Open Policy Agent) to evaluate your Rego",
    "against the plan. Absent conftest or a policy directory, it degrades green (skipped) — never fatal.",
  );
  lines.push("");
  lines.push("## Sandbox isolation");
  lines.push("");
  lines.push(
    "The agent runs under OS-level isolation (mount/PID namespaces, read-only `.git` binds, push",
    "restrictions). The `security-tests` workflow spawns a real agent, instructs it to attack the sandbox",
    "(read secrets, write `.git/hooks`, push a protected branch), and asserts each attack fails.",
  );
  lines.push("");
  lines.push("## Supply chain");
  lines.push("");
  lines.push(
    "CI workflows run with least-privilege tokens and SHA-pinned third-party actions. `pnpm sbom` builds",
    "a CycloneDX SBOM (`terramend.cdx.json`) from the same lockfile CI installs from, so a downstream",
    "scanner can answer",
    '"does the new CVE in package X affect Terramend?" without cloning the repo. A scheduled mutation-',
    "testing workflow (Stryker) guards the guardrail surface itself: it fails when the tests would no",
    "longer catch a broken guardrail.",
  );
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push(
    "_Maintained on the Terramend docs site as the fuller narrative; this in-repo copy is the",
    "source-generated guardrail reference._",
  );

  return `${lines.join("\n")}\n`;
}

// pathToFileURL (not a `file://${argv[1]}` template) so the check also works
// on Windows, where argv[1] is a backslashed path with a drive letter.
const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const outPath = join(scriptDir, "..", "docs", "security-model.md");
  writeFileSync(outPath, renderSecurityModelDoc());
  process.stdout.write(`wrote ${outPath}\n`);
}
