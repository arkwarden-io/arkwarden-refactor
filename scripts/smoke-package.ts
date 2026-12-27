/**
 * Runs the packed npm package the way a user gets it: installed into an empty folder, then
 * `--help` and one `assess` without a model or scanners. A package that fails on start must not
 * be published.
 *
 *   pnpm build && node scripts/smoke-package.ts [tarball]   (packs one when none is given)
 *
 * Dependency-free: node built-ins only.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "smoke-package-"));
const app = join(scratch, "app");
const project = join(scratch, "project");
mkdirSync(app);
mkdirSync(project);
writeFileSync(join(project, "main.tf"), 'resource "aws_s3_bucket" "b" {\n  bucket = "x"\n}\n');

// no CI variables and no tokens: the run is a user's, not this job's
const env = { PATH: process.env.PATH, HOME: scratch };
const run = (command: string, args: string[], cwd: string) =>
  execFileSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 300_000,
    stdio: ["ignore", "pipe", "pipe"],
  });

try {
  let tarball = process.argv[2] && resolve(process.argv[2]);
  if (!tarball) {
    run("npm", ["pack", "--ignore-scripts", "--pack-destination", scratch], process.cwd());
    const packed = readdirSync(scratch).find((f) => f.endsWith(".tgz"));
    if (!packed) throw new Error("npm pack wrote no tarball");
    tarball = join(scratch, packed);
  }
  run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", tarball], app);
  const akw = join(app, "node_modules", ".bin", "akw");
  const help = run(akw, ["--help"], app);
  if (!help.includes("assess")) throw new Error(`--help lists no assess command:\n${help}`);
  const report = JSON.parse(
    run(
      akw,
      ["assess", project, "--format", "json", "--fail-on", "never", "--allow-missing-scanners"],
      app,
    ),
  ) as { total?: number };
  // the native rules need no scanner: a bare resource has findings
  if (!report.total) throw new Error("assess found nothing in a configuration with known findings");
  console.log(
    `the packed package installs, prints its help and assesses (${report.total} findings)`,
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
