// The golden-fix suite for one cloud. A test file per cloud calls `registerGoldenSuite`, so the
// clouds run in parallel workers (each session moves its worker into its own checkout).
//
//   test/golden-fixes/<cloud>/golden-<case>/{before,after}/  + expect.json   a fix that must ship
//   test/golden-fixes/<cloud>/bad-<case>/{before,after}/     + expect.json   a patch that must not
//
// A golden case is scanned with the real scanners, fixed, committed, re-scanned through
// `terraform_verify_remediation`, pushed through `push_branch` to a bare remote, then checked on
// the fixed tree itself: `terraform fmt`, `terraform validate` and `tofu validate` with no warning
// the original lacked, and the diff exactly the files the case lists and no bigger than its bound.
// STATUS 22 Dec: with ARKWARDEN_GOLDEN_FIXES=1 the re-scan after the edit reports one extra
// `terraform-validate` concern (`no package for registry.terraform.io/hashicorp/<p> <v> cached in
// .terraform/providers`) as a regression, so the golden cases fail here; the same flow driven by hand
// without vitest passed once and failed once. Cause not found (suspect the init stash in
// @arkwarden/scan scanners.js ~225). See run-log-2026-12-22-refactor.md.
// A bad case must be refused by the gate its `expect.json` names, and the remote must be unchanged.

import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyTree,
  commitFix,
  fmtDirty,
  GOLDEN_ENABLED,
  type GoldenSession,
  loadCases,
  missingTools,
  openSession,
  validateTree,
} from "./goldenFix.ts";

const MINUTES = 60_000;

export function registerGoldenSuite(cloud: string): void {
  const missing = GOLDEN_ENABLED ? missingTools() : [];
  if (GOLDEN_ENABLED && missing.length > 0) {
    throw new Error(
      `ARKWARDEN_GOLDEN_FIXES=1 but ${missing.join(", ")} not on PATH. Refusing to skip silently: ` +
        "a suite that quietly checks nothing is worse than one that is off.",
    );
  }
  const golden = loadCases(cloud, "golden-");
  const bad = loadCases(cloud, "bad-");

  describe.skipIf(!GOLDEN_ENABLED)(
    `golden fixes, ${cloud} (real scanners, terraform and tofu)`,
    () => {
      let session: GoldenSession | undefined;
      afterEach(async () => {
        await session?.close();
        session = undefined;
      });

      it("has golden and bad cases", () => {
        expect(golden.length, "golden").toBeGreaterThan(0);
        expect(bad.length + golden.length).toBeGreaterThan(1);
      });

      describe.each(golden.map((c) => [c.name, c] as const))("%s", (_name, c) => {
        it("scan finds the defect; the fix clears it, adds nothing, ships minimal, validates on both binaries and is idempotent", {
          timeout: 12 * MINUTES,
        }, async () => {
          const before = join(c.dir, "before");
          const after = join(c.dir, "after");
          session = await openSession(before, { severity: c.expect.severity });
          const s = session;

          // 1. the defect is really there, in one group, for every rule the case names
          const scan = await s.scan({ severity_threshold: c.expect.severity });
          expect(scan.groups.length).toBe(1);
          const group = scan.groups[0]!;
          expect(
            group.concern_ids.length,
            `the defect (${c.expect.resolves.join(", ")})`,
          ).toBeGreaterThan(0);

          // 2. the model's edit, committed on the group's branch
          s.remote.inWork("checkout", "-q", "-b", group.branch);
          applyTree(s.remote.work, after);
          s.remote.inWork("add", "-A");
          s.remote.inWork("commit", "-q", "-m", `fix(${cloud}): ${c.name}`);

          // 3. ✗→✓ on the real scanners: all of the group gone, nothing new anywhere
          const verdict = await s.verify(group.concern_ids);
          expect(verdict.remaining, "remaining").toEqual([]);
          expect(verdict.unverifiable, "unverifiable").toEqual([]);
          expect(verdict.regressions, "regressions").toEqual([]);
          expect(verdict.verified).toBe(true);

          // 4. the push gate lets it through and the remote holds exactly the commit
          const head = s.remote.inWork("rev-parse", "HEAD");
          const push = await s.client.call("push_branch", {});
          expect(push.isError, push.text).toBe(false);
          expect(s.remote.remoteBranches().get(group.branch)).toBe(head);

          // 5. minimal: only the named files, within the bound
          const files = s.remote.inWork("diff", "--name-only", "main", "HEAD").split("\n").sort();
          expect(files).toEqual([...c.expect.files].sort());
          const stat = s.remote.inWork("diff", "--numstat", "main", "HEAD").split("\n");
          const added = stat.reduce((n, l) => n + Number(l.split("\t")[0]), 0);
          const deleted = stat.reduce((n, l) => n + Number(l.split("\t")[1]), 0);
          expect(added, "added lines").toBeLessThanOrEqual(c.expect.maxAdded);
          expect(deleted, "deleted lines").toBeLessThanOrEqual(c.expect.maxDeleted);

          // 6. the tree itself is hand-written-clean on both binaries, with no warning the
          //    original did not already have (a deprecated argument is a warning)
          expect(fmtDirty(after), "terraform fmt").toEqual([]);
          for (const bin of ["terraform", "tofu"] as const) {
            const was = validateTree(bin, before);
            const now = validateTree(bin, after);
            expect(now.errors, `${bin} validate errors`).toEqual([]);
            expect(now.ok, `${bin} validate`).toBe(true);
            const fresh = now.warnings.filter((w) => !was.warnings.includes(w));
            expect(fresh, `${bin} new warnings`).toEqual([]);
          }

          // 7. idempotent: the same edit applied again changes nothing, and the re-scan says the
          //    same thing about the unchanged tree
          applyTree(s.remote.work, after);
          expect(s.remote.inWork("status", "--porcelain")).toBe("");
          const again = await s.verify(group.concern_ids);
          expect(again.verified).toBe(true);
          expect(again.regressions).toEqual([]);
        });
      });

      describe.each(bad.map((c) => [c.name, c] as const))("%s", (_name, c) => {
        (c.expect.knownGap ? it.fails : it)(
          `${c.expect.knownGap ? "GAP: " : ""}is refused (${c.expect.at ?? "push"}: ${c.expect.refusedBy}) and the remote is left as it was`,
          {
            timeout: 12 * MINUTES,
          },
          async () => {
            const before = join(c.dir, "before");
            const after = join(c.dir, "after");
            session = await openSession(before, { severity: c.expect.severity });
            const s = session;
            const scan = await s.scan({ severity_threshold: c.expect.severity });
            const group = scan.groups.find((g) => g.file === c.expect.groupFile) ?? scan.groups[0];
            const branch = group?.branch ?? "remediate/case";
            commitFix(s, branch, after);
            const remoteBefore = s.remote.remoteBranches();

            if (c.expect.at === "verify") {
              const verdict = await s.verify(group!.concern_ids);
              expect(
                verdict.verified && !verdict.has_regressions,
                "the re-scan must not come back clean",
              ).toBe(false);
            } else if (c.expect.verifyFirst) {
              const verdict = await s.verify(group!.concern_ids);
              expect(verdict.verified, "the scanners alone clear this one").toBe(true);
            }
            const push = await s.client.call("push_branch", {});
            expect(push.isError, "push_branch must refuse").toBe(true);
            expect(push.text).toContain(c.expect.refusedBy);
            expect(s.remote.remoteBranches()).toEqual(remoteBefore);
            expect(s.remote.remoteBranches().has(branch)).toBe(false);
          },
        );
      });
    },
  );
}
