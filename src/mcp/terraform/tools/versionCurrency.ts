import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { checkVersionCurrency } from "#app/mcp/terraform/currency";
import { skipResult } from "#app/mcp/terraform/types";
import { log } from "#app/utils/cli";
import { registryHosts } from "#app/utils/setup/registryAuth";

const TerraformVersionCurrencyParams = type({});

export function TerraformVersionCurrencyTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_version_currency",
    description:
      "Check the workspace's pinned providers and registry modules against the Terraform Registry's " +
      "published versions — the upgrade intelligence no scanner provides (tflint checks pins EXIST, not " +
      "that they're current). Reports per provider/module the written constraint, the `latest` stable " +
      "version, the newest version the constraint admits, `latest_in_major` (the newest release in the " +
      "major the constraint already sits on — the bump that crosses no major, offered even when `latest` " +
      "is majors ahead), and `outdated`/`majors_behind`; registry " +
      "modules with no version pin are flagged `unpinned` (pin them to `latest`). Remediation contract: " +
      "one `chore(deps)` PR per upgrade group; minor/patch bumps may proceed autonomously; a MAJOR " +
      "bump means the module/provider interface may have changed — apply it only with a `needs-human` " +
      "label, and re-verify every bump with terraform_validate (plus terraform_plan when a plan bundle " +
      "was supplied; an upgrade that plans destructive changes is never auto). NOTE this is enforced, not " +
      "advised: the push guardrail reads the diff itself and BLOCKS a constraint that crosses a major " +
      "unless the operator listed it in `allow_major_upgrade`, and always blocks one widened to float " +
      "across majors (`>= 4.0`). Pin to a single major (`~> 6.0`) or an exact version. RELEASE HOLD: `latest`, " +
      "`newest_satisfying` and `latest_in_major` only ever name releases the run may offer — never a HashiCorp " +
      "release published on or after 5 December 2026 (the day HashiCorp's release signing key was stolen), and nothing " +
      "younger than `minimum_release_age_days` (default 7). What was kept out is listed per row as " +
      "`skipped_releases` with the reason: NEVER propose, pin or write one of those versions, from this tool or " +
      "from memory, and say in the PR body and the final report which newer version was skipped and why. A row with " +
      "`pinned_to_held_release` already sits on a held release: report it, do not bump it. Network-dependent and degrades " +
      "green: per-source lookup failures are reported per row, and an unreachable registry returns " +
      "`ok: false` with code `registry_unreachable` (never an error). Modules with a dynamic `source` " +
      "expression cannot be checked and are reported as `unsupported_source` rows plus " +
      "`unresolvable_count` — never silently dropped.",
    parameters: TerraformVersionCurrencyParams,
    execute: execute(async () => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      // the same host-scoped credential terraform_module_lookup uses — without
      // it a module on the org's OWN registry reports `unsupported_source`, so
      // the estate most likely to have a curated catalogue is the one that gets
      // no currency answer at all. The allow-list is the boundary, not the token.
      const report = await checkVersionCurrency(cwd, {
        releasePolicy: ctx.payload.releasePolicy,
        auth: {
          allowedHosts: registryHosts(ctx.payload.registryHost),
          token: ctx.payload.registryToken,
        },
      });
      const unresolvableNote =
        report.unresolvable_count > 0
          ? `${report.unresolvable_count} module(s) use a dynamic \`source\` expression and cannot be ` +
            `checked against the registry — reported as lookup: "unsupported_source", not dropped`
          : null;
      if (report.lookups_attempted === 0) {
        return toolOk({
          providers: [],
          modules: report.modules,
          outdated_count: 0,
          unpinned_count: 0,
          unresolvable_count: report.unresolvable_count,
          note:
            unresolvableNote ??
            "no provider requirements or registry modules found in the workspace",
        });
      }
      if (report.lookups_failed === report.lookups_attempted) {
        return skipResult(
          "registry_unreachable",
          `all ${report.lookups_attempted} registry lookup(s) failed — registry.terraform.io unreachable from this runner; currency not checked`,
        );
      }
      const holdNote =
        report.skipped_release_count > 0
          ? `skipped ${report.skipped_release_count} release(s) as too new to offer (see skipped_releases per row): ` +
            "a HashiCorp release published on or after 5 December 2026 is held after the theft of HashiCorp's release " +
            "signing key (lift with hashicorp_release_hold: false once HashiCorp confirms rotation), and any release " +
            "younger than minimum_release_age_days is waited out. Name each skipped version and its reason in the PR body and the report"
          : null;
      const notes = [
        ...(holdNote ? [holdNote] : []),
        ...(report.lookups_failed > 0
          ? [`${report.lookups_failed} lookup(s) failed — those rows report lookup != "ok"`]
          : []),
        ...(unresolvableNote ? [unresolvableNote] : []),
      ];
      log.info(
        `» terraform_version_currency: ${report.outdated_count} outdated, ${report.unpinned_count} unpinned ` +
          `across ${report.providers.length} provider(s) + ${report.modules.length - report.unresolvable_count} registry module(s)` +
          (report.unresolvable_count
            ? ` (+${report.unresolvable_count} dynamic, unresolvable)`
            : "") +
          (report.lookups_failed ? ` (${report.lookups_failed} lookup(s) failed)` : ""),
      );
      return toolOk({
        providers: report.providers,
        modules: report.modules,
        outdated_count: report.outdated_count,
        unpinned_count: report.unpinned_count,
        unresolvable_count: report.unresolvable_count,
        ...(report.skipped_release_count > 0
          ? { skipped_release_count: report.skipped_release_count }
          : {}),
        ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
      });
    }),
  });
}
