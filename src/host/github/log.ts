// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import * as core from "@actions/core";
import type { CiLog } from "#app/host/types";
import { neutraliseWorkflowCommands } from "#app/utils/log";

/** {@link CiLog} over `@actions/core`, which already escapes workflow commands. */
export class GitHubLog implements CiLog {
  info(message: string): void {
    // `core.info` does not escape, and a message can carry scanner or tool text
    core.info(neutraliseWorkflowCommands(message));
  }

  warning(message: string, at?: { path: string; line?: number }): void {
    core.warning(message, annotation(at));
  }

  error(message: string, at?: { path: string; line?: number }): void {
    core.error(message, annotation(at));
  }

  setSecret(value: string): void {
    if (value !== "") core.setSecret(value);
  }

  setOutput(name: string, value: string): void {
    core.setOutput(name, value);
  }

  /** Appends the file to the job summary page. */
  uploadSummary(path: string): void {
    if (!isAbsolute(path)) throw new Error(`the summary path must be absolute: ${path}`);
    core.summary
      .addRaw(readFileSync(path, "utf8"))
      .write()
      .catch((error: unknown) => {
        core.warning(`could not write the job summary: ${String(error)}`);
      });
  }
}

function annotation(at: { path: string; line?: number } | undefined): core.AnnotationProperties {
  return at === undefined
    ? {}
    : { file: at.path, ...(at.line === undefined ? {} : { startLine: at.line }) };
}
