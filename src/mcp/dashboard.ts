import { type } from "arktype";
import { COMMENT_COMMAND, PRODUCT_NAME } from "#app/brand";
import { scaffoldingStrings } from "#app/i18n/scaffolding";
import type { GitHubToolContext } from "#app/mcp/capabilityContext";
import { defangRemoteImages } from "#app/mcp/remoteImages";
import { isEngineBot } from "#app/mcp/reviewMarkers";
import { recordCreatedTarget } from "#app/mcp/scope";
import { execute, tool } from "#app/mcp/shared";
import { SEVERITIES } from "#app/scan/index";
import { log } from "#app/utils/cli";
import type { UserFacingLanguage } from "#app/utils/config/payload";
import { fixDoubleEscapedString } from "#app/utils/fixDoubleEscapedString";
import { redactSecrets } from "#app/utils/redact";
import { COUNTS_ONLY_NOTE, findingDetailsShown } from "#app/utils/run/findingDetails";

/**
 * The per-repo "Remediation Dashboard" issue (Renovate's single pinned
 * Dependency Dashboard, mapped to ArkWarden). ONE issue per repo gives the
 * maintainer a stable, at-a-glance view of the Terraform remediation state:
 * which remediation PRs are open, which concern-groups are waiting (held back by
 * the per-run/concurrency caps), and which findings are suppressed. A waiting
 * group is opened on demand from the dashboard's Remediate button or a
 * `@arkwarden fix …` comment — the surfaces that actually dispatch a run.
 *
 * This file is the engine seam: a pure body renderer (`buildDashboardBody`) and
 * an upsert tool that finds-or-creates the single issue. Each waiting row carries
 * a hidden `<!-- group:ID -->` anchor reserved for a future tick-to-request
 * consumer (a Renovate-style checkbox read back on the next run); that consumer
 * is not yet wired, so the body renders a plain list rather than a checkbox that
 * would silently do nothing. In keeping with the product's hard rule, the
 * dashboard never merges or deploys anything.
 */

/** trailing marker that identifies the dashboard issue when we search for it. */
export const DASHBOARD_MARKER = "<!-- arkwarden:remediation-dashboard -->";
/** label applied to the dashboard issue (the primary find key + a pin target). */
export const DASHBOARD_LABEL = "arkwarden-dashboard";
export const DASHBOARD_TITLE = `${PRODUCT_NAME} — Remediation Dashboard`;

interface DashboardOpenPr {
  number: number;
  title: string;
  url: string;
  group_id?: string;
  zombie?: boolean;
}
interface DashboardPending {
  title: string;
  severity?: string;
  files?: string;
  group_id?: string;
  reason?: string;
}
interface DashboardSuppressed {
  title: string;
  reason?: string;
}
export interface DashboardData {
  open_prs: DashboardOpenPr[];
  pending: DashboardPending[];
  suppressed?: DashboardSuppressed[];
  note?: string;
}

/**
 * Render the dashboard issue body (pure — no I/O). The trailing {@link
 * DASHBOARD_MARKER} lets the upsert recognise the issue on the next run. The
 * fixed section headers/notes are localized by the run's `language` (default
 * English); the data rows (PR titles, counts, group markers) are unchanged.
 *
 * When the run counts its findings (`named` false: a public repository under
 * `details: auto`, or `details: counts`), the waiting groups and the suppressed
 * findings are the repository's backlog, so they are counted (the waiting ones by
 * severity) and the free-text note and the group anchors are left out. The open
 * pull requests stay listed: each is already public.
 */
export function buildDashboardBody(
  data: DashboardData,
  language: UserFacingLanguage = "en",
  named = true,
): string {
  const t = scaffoldingStrings(language);
  const lines: string[] = [];
  lines.push(t.maintainedBy);
  lines.push("");

  lines.push(`## ${t.openPrs} (${data.open_prs.length})`);
  if (data.open_prs.length === 0) {
    lines.push(t.noneOpen);
  } else {
    for (const pr of data.open_prs) {
      lines.push(`- [#${pr.number}](${pr.url}) — ${pr.title}${pr.zombie ? " · ⚠️ stale" : ""}`);
    }
  }
  lines.push("");

  lines.push(`## ${t.waiting} (${data.pending.length})`);
  if (data.pending.length === 0) {
    lines.push(t.nothingWaiting);
  } else {
    lines.push(t.openOnDemand);
    if (!named) lines.push(`- ${countBySeverity(data.pending)}`);
    for (const p of named ? data.pending : []) {
      const sev = p.severity ? ` \`${p.severity}\`` : "";
      const files = p.files ? ` — ${p.files}` : "";
      const reason = p.reason ? ` _(${p.reason})_` : "";
      const marker = p.group_id ? ` <!-- group:${p.group_id} -->` : "";
      lines.push(`- **${p.title}**${sev}${files}${reason}${marker}`);
    }
  }
  lines.push("");

  const suppressed = data.suppressed ?? [];
  if (suppressed.length > 0) {
    lines.push(`## ${t.suppressed} (${suppressed.length})`);
    for (const s of named ? suppressed : []) {
      lines.push(`- ${s.title}${s.reason ? ` — _${s.reason}_` : ""}`);
    }
    lines.push("");
  }

  if (data.note && named) {
    lines.push(data.note);
    lines.push("");
  }
  if (!named) {
    lines.push(`_${COUNTS_ONLY_NOTE}_`);
    lines.push("");
  }

  lines.push(DASHBOARD_MARKER);
  return lines.join("\n");
}

/**
 * "2 `high`, 1 `low`, 1 of no known severity", most severe first. A severity is model text,
 * so only the known words are echoed; anything else is counted without it.
 */
function countBySeverity(pending: DashboardPending[]): string {
  const counts = new Array<number>(SEVERITY_ORDER.length + 1).fill(0);
  for (const p of pending) {
    const i = SEVERITY_ORDER.indexOf((p.severity ?? "").trim().toLowerCase());
    const slot = i === -1 ? SEVERITY_ORDER.length : i;
    counts[slot] = (counts[slot] ?? 0) + 1;
  }
  return counts
    .map((n, i) =>
      n === 0
        ? ""
        : i < SEVERITY_ORDER.length
          ? `${n} \`${SEVERITY_ORDER[i]}\``
          : `${n} of no known severity`,
    )
    .filter(Boolean)
    .join(", ");
}
const SEVERITY_ORDER: readonly string[] = SEVERITIES;

const RemediationDashboardParams = type({
  open_prs: type({
    number: type.number,
    title: type.string,
    url: type.string,
    "group_id?": type.string,
    "zombie?": type.boolean,
  })
    .array()
    .describe(
      "the currently-open remediation PRs (pass `pull_requests` from list_remediation_prs).",
    ),
  pending: type({
    title: type.string,
    "severity?": type.string,
    "files?": type.string,
    "group_id?": type.string,
    "reason?": type.string,
  })
    .array()
    .describe(
      "concern groups not yet opened as PRs — e.g. held back by max_prs/pr_concurrent_limit, or awaiting an on-demand request. Pass the scan groups you did NOT open this run.",
    ),
  suppressed: type({ title: type.string, "reason?": type.string })
    .array()
    .describe("findings suppressed via inline skips / ignore rules (optional).")
    .optional(),
  "note?": type.string.describe("an optional free-text note appended to the dashboard."),
});

/**
 * Create or update the single per-repo Remediation Dashboard issue. Idempotent:
 * finds the existing issue by the {@link DASHBOARD_LABEL} + marker and updates
 * its body, else creates it. Bound by the same `push: disabled` read-only gate as
 * the other issue/PR writes.
 */
export function UpsertRemediationDashboardTool(ctx: GitHubToolContext) {
  return tool({
    name: "upsert_remediation_dashboard",
    description:
      `Create or update the repo's single ${PRODUCT_NAME} Remediation Dashboard issue: a stable, pinned ` +
      "summary of open remediation PRs, the concern groups waiting to be opened (each requestable on demand " +
      `via the Remediate button or a \`${COMMENT_COMMAND} fix\` comment), and suppressed findings. Idempotent — it ` +
      "reuses the existing dashboard issue (found by " +
      `the \`${DASHBOARD_LABEL}\` label) instead of filing a new one each run. Call it at the END of a ` +
      "Remediate/RefreshRemediation run with the current state. Blocked under `push: disabled`. Never merges.",
    parameters: RemediationDashboardParams,
    // Creates or updates a GitHub issue, so it belongs in the subagent deny set —
    // the flag was missing, which meant subagents could write the repo's dashboard
    // issue. Found by the verb-name ratchet in server.test.ts.
    mutates: true,
    reach: "github",
    execute: execute(async (data) => {
      if (ctx.payload.push === "disabled") {
        throw new Error(
          "Updating the remediation dashboard is disabled. This repository is configured for read-only access (push: disabled).",
        );
      }
      const owner = ctx.repo.owner;
      const repo = ctx.repo.name;
      // the pending items are model text derived from repository content, and the issue is
      // readable by everyone who can read the repository
      const body = redactSecrets(
        defangRemoteImages(
          fixDoubleEscapedString(
            buildDashboardBody(
              data as DashboardData,
              ctx.payload.language,
              findingDetailsShown(ctx.toolState),
            ),
          ),
        ),
      );

      // Find the existing dashboard: a single OPEN issue carrying our label. The
      // listForRepo result includes PRs too (a PR is an issue), so exclude those
      // and require the marker — belt and braces against a label collision — and an engine
      // account as its author: anyone who can label an issue could otherwise have it overwritten
      // and put in this run's write scope.
      const candidates = await ctx.octokit.paginate(ctx.octokit.rest.issues.listForRepo, {
        owner,
        repo,
        state: "open",
        labels: DASHBOARD_LABEL,
        per_page: 100,
      });
      const existing = candidates.find(
        (i) => !i.pull_request && isEngineBot(i.user) && (i.body ?? "").includes(DASHBOARD_MARKER),
      );

      if (existing) {
        const updated = await ctx.octokit.rest.issues.update({
          owner,
          repo,
          issue_number: existing.number,
          body,
        });
        recordCreatedTarget(ctx, existing.number);
        log.info(`» updated remediation dashboard issue #${existing.number}`);
        return {
          success: true,
          action: "updated" as const,
          number: existing.number,
          url: updated.data.html_url,
        };
      }

      const created = await ctx.octokit.rest.issues.create({
        owner,
        repo,
        title: DASHBOARD_TITLE,
        body,
        labels: [DASHBOARD_LABEL],
      });
      recordCreatedTarget(ctx, created.data.number);
      log.info(`» created remediation dashboard issue #${created.data.number}`);
      return {
        success: true,
        action: "created" as const,
        number: created.data.number,
        url: created.data.html_url,
      };
    }),
  });
}
