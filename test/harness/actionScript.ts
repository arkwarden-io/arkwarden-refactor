// The scripted model for the whole-Action tests (see `actionStandIns.ts`): what a model would do in
// a remediation, written as steps whose arguments come from what the tools replied.

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// biome-ignore lint/style/noRestrictedImports: decode reads the tool reply; the rule guards encode
import { decode } from "@toon-format/toon";
import { buildLocalContext } from "#app/mcp/buildLocalContext";
import { buildLocalTools } from "#app/mcp/localServer";
import { ark, runAction, type StandIns, type Step, say, tool } from "./actionStandIns.ts";

export type Group = { id: string; file: string; branch: string; concern_ids: string[] };

export const AWS_PROVIDER = `terraform {
  required_version = "~> 1.5"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}
`;

export const OPEN_SSH = `variable "vpc_id" {
  type = string
}

resource "aws_security_group" "ssh" {
  name        = "ark-golden-ssh"
  description = "SSH from the office"
  vpc_id      = var.vpc_id

  ingress {
    description = "ssh"
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}
`;
export const OFFICE_SSH = OPEN_SSH.replace('["0.0.0.0/0"]', '["10.0.0.0/8"]');

export const PUBLIC_DB = `resource "aws_db_instance" "main" {
  identifier                  = "ark-golden-db"
  engine                      = "postgres"
  instance_class              = "db.t3.micro"
  allocated_storage           = 20
  username                    = "app"
  manage_master_user_password = true
  storage_encrypted           = false
  publicly_accessible         = true
  skip_final_snapshot         = true
}
`;
export const PRIVATE_DB = PUBLIC_DB.replace("= false\n  publicly", "= true\n  publicly").replace(
  "publicly_accessible         = true",
  "publicly_accessible         = false",
);

/** the groups of the scan the run made (the first tool result that lists them) */
export function scanGroups(results: { text: string }[]): Group[] {
  for (const r of results) {
    if (!r.text.includes("concern_ids")) continue;
    const decoded = decode(r.text) as { groups?: Group[] };
    if (decoded.groups) return decoded.groups;
  }
  throw new Error(
    `no scan groups in:\n${results.map((r) => r.text.slice(0, 300)).join("\n---\n")}`,
  );
}

/** read a file, then write it: the model's native tools refuse a write of a file it has not read */
export function edit(s: () => StandIns, file: string, content: string): Step[] {
  return [
    () => tool("Read", { file_path: join(s().work, file) }),
    () => tool("Write", { file_path: join(s().work, file), content }),
  ];
}

export const git = (command: string, ...args: string[]) => ark("git", { command, args });

/** one fix taken all the way: its group's branch, the edit, the re-scan, the push, the PR */
export function fixGroup(
  s: () => StandIns,
  pick: (groups: Group[]) => Group,
  edits: Record<string, string>,
  title: string,
): Step[] {
  const group = (results: { text: string }[]) => pick(scanGroups(results));
  return [
    git("checkout", "main"),
    (r) => git("checkout", "-b", group(r).branch),
    ...Object.entries(edits).flatMap(([file, content]) => edit(s, file, content)),
    git("add", "-A"),
    git("commit", "-m", title),
    (r) => ark("terraform_verify_remediation", { concern_ids: group(r).concern_ids }),
    ark("push_branch"),
    ark("create_pull_request", { title, body: `## ${title}\n\nScripted.` }),
  ];
}

export const remediation = (...steps: Step[]): Step[] => [
  ark("select_mode", { mode: "Remediate" }),
  ark("terraform_scan"),
  ...steps,
  ark("report_progress", { body: "Finished." }),
  say("Finished."),
];

/** the run as a workflow with a model key of its own would start it */
export function byokRun(
  s: StandIns,
  inputs: Record<string, string> = {},
  options: Omit<Parameters<typeof runAction>[1], "inputs"> = {},
) {
  return runAction(s, {
    ...options,
    inputs: {
      mode: "Remediate",
      shell: "disabled",
      model: "anthropic/claude-opus",
      severity_threshold: "high",
      ...inputs,
    },
    env: {
      ANTHROPIC_API_KEY: "sk-ant-standin-000000000000000000000000",
      ANTHROPIC_BASE_URL: `${s.url}/model`,
      API_URL: `${s.url}/cloud`,
      ...options.env,
    },
  });
}

/** every reply a tool gave the scripted model, from its longest conversation */
export function replies(s: StandIns): { text: string; isError: boolean }[] {
  const last = s.modelRequests.reduce<(typeof s.modelRequests)[number] | undefined>(
    (best, r) => ((best?.messages.length ?? 0) > r.messages.length ? best : r),
    undefined,
  );
  if (!last) return [];
  return (last.messages as { role: string; content: unknown }[]).flatMap((m) =>
    Array.isArray(m.content)
      ? (m.content as { type: string; content?: unknown; is_error?: boolean }[])
          .filter((b) => b.type === "tool_result")
          .map((b) => ({
            text:
              typeof b.content === "string"
                ? b.content
                : ((b.content as { text?: string }[] | undefined) ?? [])
                    .map((c) => c.text ?? "")
                    .join("\n"),
            isError: b.is_error === true,
          }))
      : [],
  );
}

/** the binaries a remediation run needs, or `ARKWARDEN_ACTION_E2E` unset */
export const ACTION_E2E = process.env.ARKWARDEN_ACTION_E2E === "1";

/** the groups one scan of `files` reports: concern ids and branches are content-derived, so a
 *  test knows what a dispatch would name before the run */
export async function scanTree(files: Record<string, string>): Promise<Group[]> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ark-scan-")));
  const cwd = process.cwd();
  try {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
    process.chdir(dir);
    const scan = buildLocalTools(buildLocalContext({ cwd: dir })).find(
      (t) => t.name === "terraform_scan",
    ) as unknown as { execute: (a: unknown) => Promise<{ content: { text?: string }[] }> };
    const reply = await scan.execute({ severity_threshold: "high" });
    return scanGroups([{ text: reply.content.map((c) => c.text ?? "").join("\n") }]);
  } finally {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  }
}
