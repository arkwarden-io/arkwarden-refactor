/**
 * A synthetic Terraform estate, for measuring the scan rather than judging it.
 *
 * The perf guard and the benchmark need the same tree, and they need it to be
 * the same tree TOMORROW: a measurement taken against `fixtures/terraform-bad`
 * would move every time someone edited that fixture for an unrelated rule, and a
 * ratio that drifts for reasons unrelated to the scanner is a ratio nobody will
 * trust enough to keep. So the shape is generated from parameters here, and the
 * numbers the guard asserts are properties of the SCANNER, not of a checked-in
 * file that anyone may reasonably change.
 *
 * WHAT IT DELIBERATELY CONTAINS. Every construct that costs the parser something:
 * heredocs (a body the brace matcher must skip wholesale), comments carrying an
 * unbalanced `}`, interpolations (braces inside strings), nested `lifecycle`
 * blocks, and enough resources per file that per-file overhead is not what is
 * being measured. A tree of empty blocks would parse quickly and prove nothing.
 *
 * It is NOT a correctness fixture. Nothing asserts on which concerns come out of
 * it — only on how much text was walked to produce them.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface SyntheticTreeShape {
  /** leaf directories to create. */
  dirs?: number;
  /** `.tf` files per directory. */
  filesPerDir?: number;
  /** `resource` blocks per file. */
  resourcesPerFile?: number;
}

const RESOURCE_TYPES = [
  "aws_db_instance",
  "aws_s3_bucket",
  "aws_instance",
  "azurerm_mssql_database",
  "google_sql_database_instance",
  "aws_security_group",
];

/** The per-file preamble: the block keywords the pack scans for that are NOT
 *  `resource`, so a measurement covers every top-level pass and not just one. */
function preamble(dir: number): string {
  return `terraform {
  required_version = ">= 1.5"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  region = "eu-west-1"
}

variable "env" {
  description = "environment"
  type        = string
}

output "arn" {
  value = "arn:aws:s3:::bucket-${dir}"
}

locals {
  tags = {
    Owner = "platform"
    Cost  = "shared"
  }
}

`;
}

function resource(type: string, name: string, dir: number): string {
  // the heredoc, the unbalanced brace in a comment and the interpolation are all
  // load-bearing: each is a span the brace matcher must skip rather than count.
  return `resource "${type}" "${name}" {
  name      = "svc-${dir}-${name}"
  region    = "eu-west-1"
  password  = var.secret
  user_data = <<EOT
#!/bin/bash
echo "an unbalanced } inside a heredoc"
EOT
  # a trailing comment with a } brace
  tags = {
    Name = "svc-${dir}"
    Env  = "\${var.env}"
  }
  lifecycle {
    prevent_destroy = var.protect
  }
}

`;
}

/** Write the tree under `root` and return the total characters of `.tf` source
 *  written — the denominator every ratio in the perf guard is taken against. */
export function writeSyntheticTree(root: string, shape: SyntheticTreeShape = {}): number {
  const dirs = shape.dirs ?? 12;
  const filesPerDir = shape.filesPerDir ?? 4;
  const resourcesPerFile = shape.resourcesPerFile ?? 8;
  let chars = 0;
  for (let d = 0; d < dirs; d++) {
    // a nested shape, so the walk descends rather than reading one flat dir.
    const dir = join(root, `mod${d % 4}`, `svc${d}`);
    mkdirSync(dir, { recursive: true });
    for (let f = 0; f < filesPerDir; f++) {
      let hcl = preamble(d);
      for (let r = 0; r < resourcesPerFile; r++) {
        hcl += resource(RESOURCE_TYPES[(r + f) % RESOURCE_TYPES.length] as string, `r${f}_${r}`, d);
      }
      writeFileSync(join(dir, `f${f}.tf`), hcl);
      chars += hcl.length;
    }
  }
  return chars;
}
