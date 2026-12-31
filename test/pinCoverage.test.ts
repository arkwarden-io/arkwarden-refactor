// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Every tool version and checksum written in a workflow or in a template customers copy must be
 * held to something here. `dockerfileToolPins.test.ts` checks the places it names; this one reads
 * the files and fails on a pin nobody named, so a new one cannot go unwatched.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (rel: string): string => readFileSync(join(root, rel), "utf8");

const files = [
  "README.md",
  ...readdirSync(join(root, "docs", "i18n"))
    .filter((name) => name.startsWith("README."))
    .map((name) => `docs/i18n/${name}`),
  ...[".github/workflows", "examples"].flatMap((dir) =>
    readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
      .filter((name) => /\.ya?ml$/.test(name))
      .map((name) => `${dir}/${name.replace(/\\/g, "/")}`),
  ),
];

const dockerfile = read("Dockerfile");
const arg = (name: string): string =>
  new RegExp(`^ARG ${name}=(\\S+)`, "m").exec(dockerfile)?.[1] ?? `no ARG ${name}`;
const bare = (version: string): string => version.replace(/^v/, "");
const requirements = read("docker/checkov-requirements.txt");
const asteval = /^asteval==(\S+)/m.exec(requirements)?.[1] ?? "no asteval";
const node = arg("NODE_VERSION").split(".")[0] ?? "";
const uv = /astral-sh\/uv:([\d.]+)@/.exec(dockerfile)?.[1] ?? "no uv";
const cli = (JSON.parse(read("package.json")) as { version: string }).version;

/**
 * What each pin may be. A tool the image does not carry is written out here with its checksum,
 * so a bump has to change both in this list.
 */
const ALLOWED: Record<string, readonly string[]> = {
  TF_VERSION: [arg("TF_VERSION")],
  TERRAFORM_VERSION: [arg("TF_VERSION")],
  terraform_version: [arg("TF_VERSION")],
  TF_SHA256: [arg("TF_SHA256_AMD64")],
  TERRAFORM_SHA256: [arg("TF_SHA256_AMD64")],
  tflint_version: [arg("TFLINT_VERSION")],
  TRIVY_VERSION: [arg("TRIVY_VERSION"), bare(arg("TRIVY_VERSION"))],
  TRIVY_SHA256: [arg("TRIVY_SHA256_AMD64")],
  CHECKOV_VERSION: [arg("CHECKOV_VERSION")],
  CHECKOV_REQUIREMENTS_SHA256: [createHash("sha256").update(requirements).digest("hex")],
  ASTEVAL_VERSION: [asteval],
  // setup-trivy and setup-uv both call it `version`
  version: [arg("TRIVY_VERSION"), uv],
  // setup-uv: the sha256 of uv 0.13.14's x86_64 Linux archive
  checksum:
    uv === "0.13.14" ? ["7102a7a85acbd33cd847451ead0b1e955ce28029e17ddb6bcc2bbc35f8fa2595"] : [],
  "node-version": [node],
  // Azure Pipelines: NodeTool and UsePythonVersion
  versionSpec: [`${node}.x`, "3.12"],
  CONFTEST_VERSION: ["0.56.0"],
  // each from the release's own checksum file
  CONFTEST_SHA256: ["620f41640d63bbde1646a108ce2816ba54c980466ceebb7e754dda2d508e8cd5"],
  GITLEAKS_SHA256: ["5bc41815076e6ed6ef8fbecc9d9b75bcae31f39029ceb55da08086315316e3ba"],
  // the digest GitHub lists for the release's linux_amd64 zip
  TOFU_VERSION: ["1.13.11"],
  TOFU_SHA256: ["3bbd03884e96daa05e11c94ae3d785ba4506d945993c636868eb9b847e3298ba"],
  TFAUTOMV_VERSION: ["0.7.0"],
  TFAUTOMV_SHA256: ["aac0bf3160b8a45fb628571ff1cbcecde4fdb252099a019c56cb861ccbd2952b"],
  ARKWARDEN_VERSION: [cli],
  // the CLI release the split examples run, with the npm integrity of that release
  ARKWARDEN_CLI_VERSION: ["0.2.24"],
  ARKWARDEN_CLI_INTEGRITY: [
    "sha512-poqdmjH2FskTNz2JnNTQuztjn772gAb6ulnFN2KcMMYItuj9Yn2SjdaLgd4h2s+s0T25RhXJGRpn1eT9flo82g==",
  ],
};

/** The one download written with its version in the URL: the optional gitleaks step. */
const GITLEAKS = "releases/download/v8.21.2/gitleaks_8.21.2_linux_x64.tar.gz";

/** `name: value` or `name=value` where the name says version or checksum and the value is literal. */
const PIN =
  /(?<![\w.-])([\w-]*(?:VERSION|SHA256|INTEGRITY|[Vv]ersion|[Cc]hecksum|versionSpec))(?:: *|=)["']?(v?\d[\w.+-]*|sha\d+-[\w+/=]+|[0-9a-f]{64})(?![\w$])/g;

const pins = files.flatMap((file) =>
  read(file)
    .split("\n")
    .flatMap((line, i) =>
      [...line.matchAll(PIN)].map((m) => ({
        at: `${file}:${i + 1}`,
        name: m[1] ?? "",
        value: m[2] ?? "",
      })),
    ),
);

describe("every tool pin in the workflows and templates is checked", () => {
  it("finds them (guards the pattern)", () => {
    expect(pins.length).toBeGreaterThan(100);
    expect(new Set(pins.map((p) => p.name))).toEqual(new Set(Object.keys(ALLOWED)));
  });

  it("has no pin that differs from, or is missing in, the list", () => {
    const wrong = pins
      .filter((p) => !ALLOWED[p.name]?.includes(p.value))
      .map((p) => `${p.at} ${p.name}=${p.value}`);
    expect(wrong).toEqual([]);
  });

  it("checks a pinned sha256 in every step that downloads conftest or gitleaks", () => {
    for (const tool of ["conftest", "gitleaks"]) {
      const downloads = files.filter((file) => read(file).includes(`${tool}/releases/download/`));
      expect(downloads.length, `a file downloads ${tool}`).toBeGreaterThan(0);
      const unchecked = downloads.filter(
        (file) => !read(file).includes(`echo "\${${tool.toUpperCase()}_SHA256}  `),
      );
      expect(unchecked, tool).toEqual([]);
    }
  });

  it("installs by `==` and by container tag only what is held above", () => {
    const wrong = files.flatMap((file) => {
      const text = read(file);
      return [
        ...[...text.matchAll(/(?<![\w-])([a-z][\w-]*)==(\d+\.\d+\.\d+)/g)]
          .filter(([, tool, version]) => {
            if (tool === "checkov") return version !== arg("CHECKOV_VERSION");
            // eval-scan.yml names checkov's own, older pin in a comment
            return tool !== "asteval" || (version !== asteval && version !== "1.0.6");
          })
          .map((m) => `${file}: ${m[0]}`),
        ...[...text.matchAll(/^\s*(?:- )?image:\s*["']?(\S+?)["']?\s*$/gm)]
          .map((m) => m[1] ?? "")
          .filter((image) => !image.startsWith(`node:${node}-`))
          .map((image) => `${file}: image ${image}`),
        ...[...text.matchAll(/releases\/download\/v?\d[^\s"']*/g)]
          .filter((m) => m[0] !== GITLEAKS)
          .map((m) => `${file}: ${m[0]}`),
      ];
    });
    expect(wrong).toEqual([]);
  });
});
