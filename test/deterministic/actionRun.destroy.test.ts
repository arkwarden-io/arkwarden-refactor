// REF-40(b): a fix that replaces a stateful resource, judged from a plan bundle that `plan-bundle`
// took of the very commit being pushed, with the whole Action run against local stand-ins. Opt in
// with ARKWARDEN_ACTION_E2E=1.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACTION_E2E,
  AWS_PROVIDER,
  byokRun,
  git,
  remediation,
  replies,
  scanGroups,
  scanTree,
} from "../harness/actionScript.ts";
import { ark, type StandIns, type Step, startStandIns } from "../harness/actionStandIns.ts";

// no refresh and no identity calls: the plan is computed from the state file alone
const PROVIDER = `provider "aws" {
  region                      = "eu-west-2"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
  skip_region_validation      = true
}
`;

const DB = `resource "aws_db_instance" "main" {
  identifier                  = "ark-golden-db"
  engine                      = "postgres"
  instance_class              = "db.t3.micro"
  allocated_storage           = 20
  username                    = "app"
  manage_master_user_password = true
  storage_encrypted           = false
  publicly_accessible         = false
  skip_final_snapshot         = true
}
`;
const ENCRYPTED = DB.replace(
  "storage_encrypted           = false",
  "storage_encrypted           = true",
);

const STATE = `{
  "version": 4,
  "terraform_version": "1.16.6",
  "serial": 1,
  "lineage": "00000000-0000-0000-0000-000000000040",
  "outputs": {},
  "resources": [
    {
      "mode": "managed",
      "type": "aws_db_instance",
      "name": "main",
      "provider": "provider[\\"registry.terraform.io/hashicorp/aws\\"]",
      "instances": [
        {
          "schema_version": 2,
          "attributes": {
            "id": "db-STANDIN",
            "identifier": "ark-golden-db",
            "engine": "postgres",
            "instance_class": "db.t3.micro",
            "allocated_storage": 20,
            "username": "app",
            "manage_master_user_password": true,
            "storage_encrypted": false,
            "publicly_accessible": false,
            "skip_final_snapshot": true,
            "region": "eu-west-2"
          }
        }
      ]
    }
  ],
  "check_results": null
}
`;

const FILES = {
  "versions.tf": AWS_PROVIDER,
  "provider.tf": PROVIDER,
  "db.tf": DB,
  "terraform.tfstate": STATE,
  ".gitignore": ".terraform/\n",
};

let s: StandIns | undefined;
afterEach(async () => {
  await s?.close();
  s = undefined;
});

/** the fix committed on its branch, planned by the credentials job, and a run that pushes it */
async function pushPlannedReplacement(inputs: Record<string, string>) {
  const [group] = await scanTree({ "versions.tf": AWS_PROVIDER, "db.tf": DB });
  s = await startStandIns(FILES);
  const branch = group!.branch;
  s.inWork("checkout", "-q", "-b", branch);
  writeFileSync(join(s.work, "db.tf"), ENCRYPTED);
  s.inWork("commit", "-q", "-am", "encrypt the database");

  // the plan job has a checkout of its own: what `terraform init` leaves there is not the agent's
  const planCheckout = join(s.root, "plan-checkout");
  s.inWork("clone", "-q", "--branch", branch, s.work, planCheckout);
  const bundle = join(s.root, "bundle.json");
  execFileSync(
    process.execPath,
    [
      join(import.meta.dirname, "..", "..", "src", "cli.ts"),
      "plan-bundle",
      planCheckout,
      "--trust-tree",
      "--out",
      bundle,
    ],
    {
      env: {
        PATH: process.env.PATH,
        HOME: s.root,
        AWS_ACCESS_KEY_ID: "AKIASTANDIN",
        AWS_SECRET_ACCESS_KEY: "standin",
        TF_CLI_ARGS_plan: "-refresh=false",
        ...(process.env.ARKWARDEN_TF_CLI_CONFIG
          ? { TF_CLI_CONFIG_FILE: process.env.ARKWARDEN_TF_CLI_CONFIG }
          : {}),
      },
      stdio: "pipe",
    },
  );
  s.inWork("checkout", "-q", "main");

  const steps: Step[] = [
    git("checkout", branch),
    ark("terraform_plan"),
    (r) => ark("terraform_verify_remediation", { concern_ids: scanGroups(r)[0]!.concern_ids }),
    ark("push_branch"),
    ark("create_pull_request", { title: "encrypt the database", body: "## Encrypt\n\nScripted." }),
  ];
  s.script(remediation(...steps));
  const run = await byokRun(s, inputs, {
    env: {
      ARKWARDEN_PLAN_BUNDLE_PATH: bundle,
      ARKWARDEN_PLAN_BUNDLE_SHA256: createHash("sha256").update(readFileSync(bundle)).digest("hex"),
    },
  });
  const said = replies(s).map((r) => r.text);
  return { s, run, branch, said };
}

describe.skipIf(!ACTION_E2E)("a planned replacement of a database", () => {
  it("is not pushed without allow_replace", { timeout: 900_000 }, async () => {
    const { s, branch, said } = await pushPlannedReplacement({});
    const shown = said.slice(1).join("\n---\n");
    expect(shown).toContain("terraform plan shows this change would DESTROY or REPLACE");
    expect(shown).toContain("aws_db_instance.main");
    expect(s.remoteBranches().has(branch)).toBe(false);
    expect(s.pulls).toEqual([]);
  });

  it.each(["aws_db_instance.main", "*"])(
    "opens a pull request labelled needs-human with allow_replace %s",
    { timeout: 900_000 },
    async (allow) => {
      const { s, branch, said } = await pushPlannedReplacement({ allow_replace: allow });
      expect(s.remoteBranches().has(branch), said.slice(-4).join("\n---\n")).toBe(true);
      expect(s.pulls).toHaveLength(1);
      // this model writes no banner, so the one in the body is the engine's
      expect(JSON.stringify(s.pulls[0])).toContain("> [!CAUTION]");
      expect(
        s.requests
          .filter((r) => /\/issues\/\d+\/labels$/.test(r.path))
          .map((r) => r.body)
          .join(),
      ).toContain("needs-human");
    },
  );
});
