// SPDX-License-Identifier: AGPL-3.0-only
// The job that holds the cross-repo App key must not install anything on its runner: the
// token action keeps the key until its post step, so dependency code runs in a container.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

type Step = { uses?: string; run?: string; with?: Record<string, unknown> };
type Job = { env?: unknown; steps?: Step[] };

const root = fileURLToPath(new URL("../", import.meta.url));
const workflows = `${root}.github/workflows`;
const holders = readdirSync(workflows).flatMap((file) =>
  Object.entries(
    (parse(readFileSync(`${workflows}/${file}`, "utf8")) as { jobs: Record<string, Job> }).jobs,
  )
    .filter(([, job]) => JSON.stringify(job).includes("secrets.CROSS_REPO_APP_KEY"))
    .map(([name, job]) => [`${file}:${name}`, job] as const),
);

describe("jobs that use the cross-repo App key", () => {
  it("are only the contract test job", () => {
    expect(holders.map(([label]) => label)).toEqual(["test.yml:contracts"]);
  });

  it.each(holders)("%s installs and runs nothing on the runner", (_label, job) => {
    for (const step of job.steps ?? []) {
      if (step.uses !== undefined) {
        expect(step.uses).toMatch(/^actions\/(checkout|create-github-app-token)@[0-9a-f]{40}$/);
      }
      // what `docker run ... sh -c '...'` is given runs inside the container
      const onRunner = (step.run ?? "").replace(/ sh -ceu '[^']*'/g, "");
      expect(onRunner).not.toMatch(/\b(?:npm|npx|pnpm|yarn|corepack|node|pip)\s/);
    }
  });

  it.each(holders)("%s runs every test that compares with a sibling", (_label, job) => {
    const script = (job.steps ?? []).map((step) => step.run ?? "").join("\n");
    const readers = ["src", "test"].flatMap((dir) =>
      readdirSync(`${root}${dir}`, { recursive: true, encoding: "utf8" })
        .filter((file) => file.endsWith(".test.ts"))
        .map((file) => `${dir}/${file.replaceAll("\\", "/")}`)
        .filter((file) =>
          /describeWithSibling\(|CROSS_REPO_REQUIRED=1/.test(readFileSync(root + file, "utf8")),
        )
        // these test the helper and these workflows
        .filter(
          (file) =>
            ![
              "test/siblings.test.ts",
              "test/crossRepoKey.test.ts",
              "test/testWorkflowForks.test.ts",
            ].includes(file),
        ),
    );
    expect(readers.length).toBeGreaterThan(0);
    for (const file of readers) expect(script).toContain(file);
  });
});
