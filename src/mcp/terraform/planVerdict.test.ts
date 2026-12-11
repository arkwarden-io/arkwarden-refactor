/**
 * `terraform/planVerdict.ts` — the deterministic verdict on a plan bundle, and the words that carry it.
 */

import { describe, expect, it } from "vitest";
import { buildPlanBundle } from "#app/mcp/terraform/planBundle";
import { buildVerdict, VERDICT_MARKER, verdictMarkdown } from "#app/mcp/terraform/planVerdict";

const rc = (address: string, actions: string[]) => ({
  address,
  mode: "managed",
  type: address.split(".").at(-2),
  name: address.split(".").at(-1),
  change: { actions, before: { a: 1 }, after: { a: 2 }, after_unknown: {} },
});
const bundleOf = (
  roots: { dir?: string; changes: unknown[]; stable?: boolean; reason?: string }[],
) =>
  buildPlanBundle({
    sha: "a".repeat(40),
    fingerprint: "b".repeat(64),
    roots: roots.map((r) => ({
      dir: r.dir ?? ".",
      stable: r.stable ?? true,
      stabilityReason: r.reason,
      showJson: JSON.stringify({ format_version: "1.2", resource_changes: r.changes }),
    })),
  });

describe("buildVerdict", () => {
  it("passes a small stable plan that destroys nothing stateful", () => {
    const v = buildVerdict(bundleOf([{ changes: [rc("aws_sqs_queue.q", ["create"])] }]), []);
    expect(v.verdict).toBe("pass");
    expect(v.needs_human).toBe(false);
    expect(v.reasons).toEqual([]);
    expect(v.sha).toBe("a".repeat(40));
    expect(v.totals).toEqual({ to_add: 1, to_change: 0, to_destroy: 0, destructive: 0 });
    expect(v.roots_planned).toEqual(["."]);
  });

  it("fails on a stateful replace allow_replace does not cover, naming it", () => {
    const v = buildVerdict(
      bundleOf([{ changes: [rc("aws_db_instance.main", ["delete", "create"])] }]),
      [],
    );
    expect(v.verdict).toBe("fail");
    expect(v.needs_human).toBe(true);
    expect(v.blocked_destructive.map((b) => b.address)).toEqual(["aws_db_instance.main"]);
    expect(v.reasons[0]).toMatch(/aws_db_instance\.main/);
  });

  it("passes a covered stateful replace, but still needs a person", () => {
    const v = buildVerdict(
      bundleOf([{ changes: [rc("aws_db_instance.main", ["delete", "create"])] }]),
      ["aws_db_instance.*"],
    );
    expect(v.verdict).toBe("pass");
    expect(v.needs_human).toBe(true);
    expect(v.blocked_destructive).toEqual([]);
    expect(v.stateful_destructive).toHaveLength(1);
  });

  it("fails an unstable plan, in whichever root it was unstable", () => {
    const v = buildVerdict(
      bundleOf([
        { changes: [rc("aws_sqs_queue.q", ["create"])] },
        { dir: "env/prod", changes: [], stable: false, reason: "second plan differed" },
      ]),
      [],
    );
    expect(v.verdict).toBe("fail");
    expect(v.idempotent).toBe(false);
    expect(v.idempotency_warnings).toEqual(["env/prod: second plan differed"]);
  });

  it("judges across roots: a high blast radius needs a person without failing", () => {
    const v = buildVerdict(
      bundleOf([
        { changes: [rc("module.a.aws_vpc.v", ["update"])] },
        { dir: "env", changes: [rc("module.b.aws_vpc.v", ["update"])] },
      ]),
      [],
    );
    expect(v.verdict).toBe("pass");
    expect(v.needs_human).toBe(true);
    expect(v.blast_radius.tier).toBe("high");
    expect(v.needs_human_reasons[0]).toMatch(/high blast radius/);
  });
});

describe("verdictMarkdown", () => {
  const failing = buildVerdict(
    bundleOf([{ changes: [rc("aws_db_instance.main", ["delete", "create"])] }]),
    [],
  );

  it("carries the marker a re-run finds its comment by, the commit, and what blocked", () => {
    const md = verdictMarkdown(failing);
    expect(md).toContain(VERDICT_MARKER);
    expect(md).toContain("aaaaaaaaaaaa");
    expect(md).toMatch(/fail/i);
    expect(md).toContain("aws_db_instance.main");
    expect(md).toMatch(/allow_replace/);
  });

  it("says what a pass means and what it does not", () => {
    const md = verdictMarkdown(buildVerdict(bundleOf([{ changes: [] }]), []));
    expect(md).toMatch(/pass/i);
    expect(md).toMatch(/no model/i);
  });

  it("keeps an address from breaking out of its code span or table, and caps long lists", () => {
    const nasty = buildVerdict(
      bundleOf([
        {
          changes: [
            rc('aws_db_instance.a["x`|\n<script>"]', ["delete", "create"]),
            ...Array.from({ length: 80 }, (_, i) =>
              rc(`aws_s3_bucket.b${i}`, ["delete", "create"]),
            ),
          ],
        },
      ]),
      [],
    );
    const md = verdictMarkdown(nasty);
    expect(md).not.toContain("<script>");
    expect(md).not.toMatch(/x`\|/);
    expect(md).toMatch(/and \d+ more/);
  });
});
