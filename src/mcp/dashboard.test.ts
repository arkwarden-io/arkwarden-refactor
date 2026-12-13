import { describe, expect, it, vi } from "vitest";
import {
  buildDashboardBody,
  DASHBOARD_LABEL,
  DASHBOARD_MARKER,
  DASHBOARD_TITLE,
  type DashboardData,
  UpsertRemediationDashboardTool,
} from "#app/mcp/dashboard";
import type { ToolContext } from "#app/mcp/server";

type ToolResultShape = {
  content: [{ type: "text"; text: string }];
  isError?: boolean;
};
async function runTool(t: { execute?: unknown }, params: unknown): Promise<ToolResultShape> {
  const exec = t.execute as (p: unknown, c: unknown) => Promise<ToolResultShape>;
  return exec(params, {});
}

describe("buildDashboardBody", () => {
  const base: DashboardData = {
    open_prs: [
      { number: 12, title: "encrypt S3 state bucket", url: "https://gh/pr/12" },
      {
        number: 13,
        title: "tighten IAM",
        url: "https://gh/pr/13",
        zombie: true,
      },
    ],
    pending: [
      {
        title: "add tags everywhere",
        severity: "low",
        files: "8 files",
        group_id: "abc123",
        reason: "held back by max_prs",
      },
    ],
    suppressed: [{ title: "public bucket (intentional)", reason: "static site" }],
  };

  it("renders every section with counts, links and the marker", () => {
    const body = buildDashboardBody(base);
    expect(body).toContain("## Open remediation PRs (2)");
    expect(body).toContain("[#12](https://gh/pr/12) — encrypt S3 state bucket");
    expect(body).toContain("⚠️ stale"); // zombie PR annotated
    expect(body).toContain("## Waiting — not yet opened (1)");
    expect(body).toContain("- **add tags everywhere** `low` — 8 files _(held back by max_prs)_");
    // A plain list, not a tickable checkbox — nothing reads a ticked box back yet.
    expect(body).not.toContain("- [ ]");
    expect(body).toContain("<!-- group:abc123 -->"); // reserved anchor for a future consumer
    expect(body).toContain("## Suppressed (1)");
    expect(body).toContain("public bucket (intentional)");
    expect(body.trimEnd().endsWith(DASHBOARD_MARKER)).toBe(true);
  });

  it("shows empty states and omits the suppressed section when there's nothing", () => {
    const body = buildDashboardBody({ open_prs: [], pending: [] });
    expect(body).toContain("## Open remediation PRs (0)");
    expect(body).toContain("_None open._");
    expect(body).toContain("_Nothing waiting._");
    expect(body).not.toContain("## Suppressed");
    expect(body).toContain(DASHBOARD_MARKER);
  });

  it("localizes the fixed headers/notes but keeps the data rows and glossary verbatim", () => {
    const body = buildDashboardBody(base, "de");
    // section headers are translated…
    expect(body).toContain("## Offene Remediation-PRs (2)");
    expect(body).toContain("## Wartend — noch nicht geöffnet (1)");
    expect(body).toContain("## Unterdrückt (1)");
    expect(body).not.toContain("## Open remediation PRs");
    // …while the data, the markers and the product/command glossary stay put.
    expect(body).toContain("[#12](https://gh/pr/12) — encrypt S3 state bucket");
    expect(body).toContain("<!-- group:abc123 -->");
    expect(body).toContain("`@arkwarden fix …`");
    expect(body).toContain("Remediate"); // the button name is a product term, not translated
    expect(body.trimEnd().endsWith(DASHBOARD_MARKER)).toBe(true);
  });
});

function makeCtx(opts: { existing?: unknown[]; push?: string } = {}) {
  const listForRepo = vi.fn();
  const paginate = vi.fn(async () => opts.existing ?? []);
  const update = vi.fn(async (_p: unknown) => ({
    data: { html_url: "https://gh/issue/7" },
  }));
  const create = vi.fn(async (_p: unknown) => ({
    data: { number: 7, html_url: "https://gh/issue/7" },
  }));
  const ctx = {
    octokit: { paginate, rest: { issues: { listForRepo, update, create } } },
    repo: { owner: "octo", name: "repo" },
    payload: { push: opts.push ?? "restricted" },
    // a private repository's run: the detail is shown unless a test says otherwise
    toolState: { findingDetails: "all" },
  } as unknown as ToolContext;
  return { ctx, paginate, update, create };
}

const data = { open_prs: [], pending: [{ title: "x" }] };

describe("UpsertRemediationDashboardTool", () => {
  it("creates a labelled dashboard issue when none exists", async () => {
    const { ctx, create, update } = makeCtx({ existing: [] });
    const res = await runTool(UpsertRemediationDashboardTool(ctx), data);
    expect(res.isError).toBeUndefined();
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        title: DASHBOARD_TITLE,
        labels: [DASHBOARD_LABEL],
      }),
    );
    expect(update).not.toHaveBeenCalled();
    expect(res.content[0].text).toContain("created");
  });

  it("updates the existing dashboard issue instead of filing a new one", async () => {
    const existing = [
      {
        number: 7,
        body: `state\n${DASHBOARD_MARKER}`,
        labels: [{ name: DASHBOARD_LABEL }],
        user: { login: "github-actions[bot]", type: "Bot" },
      },
    ];
    const { ctx, create, update } = makeCtx({ existing });
    const res = await runTool(UpsertRemediationDashboardTool(ctx), data);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ issue_number: 7 }));
    expect(create).not.toHaveBeenCalled();
    expect(res.content[0].text).toContain("updated");
  });

  it("ignores a PR or a markerless issue carrying the label and creates fresh", async () => {
    const existing = [
      { number: 8, pull_request: {}, body: DASHBOARD_MARKER }, // a PR, not our issue
      { number: 9, body: "some other labelled issue" }, // no marker
    ];
    const { ctx, create, update } = makeCtx({ existing });
    await runTool(UpsertRemediationDashboardTool(ctx), data);
    expect(create).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
  });

  it("does not take over a marked issue a person wrote, and files its own", async () => {
    const existing = [
      {
        number: 9,
        body: `mine\n${DASHBOARD_MARKER}`,
        user: { login: "mallory", type: "User" },
      },
      { number: 10, body: DASHBOARD_MARKER, user: { login: "other-app[bot]", type: "Bot" } },
    ];
    const { ctx, create, update } = makeCtx({ existing });
    await runTool(UpsertRemediationDashboardTool(ctx), data);
    expect(update).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("redacts a credential a pending item echoes before it is published", async () => {
    const key = `AKIA${"IOSFODNN7EXAMPLE"}`;
    const { ctx, create } = makeCtx({ existing: [] });
    await runTool(UpsertRemediationDashboardTool(ctx), {
      open_prs: [],
      pending: [{ title: "x", reason: `found ${key} in main.tf` }],
    });
    const sent = create.mock.calls[0]?.[0] as { body: string };
    expect(sent.body).not.toContain(key);
  });

  it("is blocked under push: disabled (read-only)", async () => {
    const { ctx, create, update } = makeCtx({ push: "disabled" });
    const res = await runTool(UpsertRemediationDashboardTool(ctx), data);
    expect(res.isError).toBe(true);
    expect(res.content[0].text.toLowerCase()).toContain("read-only");
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});

describe("buildDashboardBody when the run counts its findings", () => {
  const data: DashboardData = {
    open_prs: [{ number: 12, title: "encrypt S3 state bucket", url: "https://gh/pr/12" }],
    pending: [
      { title: "public bucket in main.tf", severity: "high", files: "main.tf", group_id: "g1" },
      { title: "open security group", severity: "HIGH", reason: "held back by max_prs" },
      { title: "missing tags", severity: "low" },
      { title: "odd one", severity: "see network.tf" },
    ],
    suppressed: [{ title: "public bucket (intentional)", reason: "static site" }],
    note: "aws_s3_bucket.logs is next",
  };

  it("counts the waiting groups by severity and the suppressed findings, and names none", () => {
    const body = buildDashboardBody(data, "en", false);
    expect(body).toContain("## Waiting — not yet opened (4)");
    expect(body).toContain("- 2 `high`, 1 `low`, 1 of no known severity");
    expect(body).toContain("## Suppressed (1)");
    for (const named of [
      "public bucket",
      "main.tf",
      "open security group",
      "missing tags",
      "network.tf",
      "max_prs",
      "static site",
      "aws_s3_bucket.logs",
      "group:",
    ]) {
      expect(body).not.toContain(named);
    }
    expect(body).toContain("Findings are counted, not listed");
    expect(body.trimEnd().endsWith(DASHBOARD_MARKER)).toBe(true);
  });

  it("keeps the open pull requests listed: each is already public", () => {
    const body = buildDashboardBody(data, "en", false);
    expect(body).toContain("[#12](https://gh/pr/12) — encrypt S3 state bucket");
  });

  it("names everything when the run shows the detail", () => {
    const body = buildDashboardBody(data, "en", true);
    expect(body).toContain("public bucket in main.tf");
    expect(body).toContain("public bucket (intentional)");
    expect(body).toContain("aws_s3_bucket.logs is next");
    expect(body).not.toContain("Findings are counted");
  });
});

describe("UpsertRemediationDashboardTool and the run's details", () => {
  const pending = {
    open_prs: [],
    pending: [{ title: "public bucket in main.tf", severity: "high" }],
    suppressed: [{ title: "intentional public bucket" }],
  };
  const cases = [
    { findingDetails: undefined, named: false },
    { findingDetails: "none", named: false },
    { findingDetails: "introduced", named: false },
    { findingDetails: "all", named: true },
  ] as const;
  for (const { findingDetails, named } of cases) {
    it(`${named ? "names" : "counts"} the backlog when the run's choice is ${findingDetails ?? "undecided"}`, async () => {
      const { ctx, create } = makeCtx({ existing: [] });
      (ctx.toolState as { findingDetails?: string | undefined }).findingDetails = findingDetails;
      await runTool(UpsertRemediationDashboardTool(ctx), pending);
      const sent = (create.mock.calls[0]?.[0] as { body: string } | undefined)?.body ?? "";
      expect(sent.includes("public bucket in main.tf")).toBe(named);
      expect(sent.includes("intentional public bucket")).toBe(named);
      expect(sent.includes("1 `high`")).toBe(!named);
    });
  }
});
