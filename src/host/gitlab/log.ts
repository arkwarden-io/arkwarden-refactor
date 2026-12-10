// SPDX-License-Identifier: AGPL-3.0-or-later

import { rmSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { CiLog } from "#app/host/types";

/**
 * GitLab CI has no logging commands to set a variable or annotate a line, so this log prints
 * plain lines and writes outputs to a dotenv file the job publishes as `artifacts:reports:dotenv`
 * (docs.gitlab.com/ci/yaml, read 2026-12-10): later jobs that `needs:` this one get each line as a
 * variable. The one in-band control a job log does have is the collapsible-section marker
 * (`ESC[0K` then `section_start:` or `section_end:`); {@link neutralizeControl} removes every escape
 * byte but those of colour codes, so scanned text cannot fake or close a section.
 */

/** The file the outputs go to, relative to the project directory. The template publishes it. */
export const OUTPUTS_FILE = "arkwarden.env";

const ESC = String.fromCharCode(27);

// Every ESC byte except one that starts a colour code (`ESC[<digits;>m`). One pass is enough:
// removing a byte cannot make a new ESC, and a kept ESC is followed by `[...m`, never by `K`.
const UNSAFE_ESC = new RegExp(`${ESC}(?!\\[[0-9;]*m)`, "g");

/** Removes every escape byte but those of colour codes, so no section marker can survive. */
export function neutralizeControl(text: string): string {
  return text.replace(UNSAFE_ESC, "");
}

/**
 * Writes a file in the checkout, which the merge request supplies: whatever is at the path (a
 * committed file, or a symbolic link that would send the write elsewhere) is removed first, and the
 * file is created afresh, failing rather than following a link that appears in between.
 */
export function writeOwnFile(path: string, text: string): void {
  rmSync(path, { force: true });
  writeFileSync(path, text, { encoding: "utf8", flag: "wx" });
}

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface GitLabLogOptions {
  /** Absolute path of the dotenv file for {@link CiLog.setOutput}. */
  readonly outputsPath: string;
  /** Injected for tests. */
  readonly write?: (line: string) => void;
  readonly writeFile?: (path: string, text: string) => void;
}

export class GitLabLog implements CiLog {
  private readonly write: (line: string) => void;
  private readonly writeFile: (path: string, text: string) => void;
  private readonly outputsPath: string;
  private readonly outputs = new Map<string, string>();
  private readonly secrets = new Set<string>();

  constructor(options: GitLabLogOptions) {
    if (!isAbsolute(options.outputsPath)) {
      throw new Error(`the outputs path must be absolute: ${options.outputsPath}`);
    }
    this.outputsPath = options.outputsPath;
    this.write = options.write ?? ((line) => console.log(line));
    this.writeFile = options.writeFile ?? writeOwnFile;
  }

  info(message: string): void {
    this.write(this.clean(message));
  }

  warning(message: string, at?: { path: string; line?: number }): void {
    this.write(this.clean(`warning: ${place(at)}${message}`));
  }

  error(message: string, at?: { path: string; line?: number }): void {
    this.write(this.clean(`error: ${place(at)}${message}`));
  }

  /**
   * The runner masks only variables the project declared masked, so a value registered here is
   * masked in what this log prints. It cannot reach text another process prints.
   */
  setSecret(value: string): void {
    if (value !== "") this.secrets.add(value);
  }

  /** `findings-gate` becomes `findings_gate`: a dotenv key is a shell-style name. */
  setOutput(name: string, value: string): void {
    const key = name.replace(/-/g, "_");
    if (!VARIABLE_NAME.test(key)) throw new Error(`not a valid variable name: ${name}`);
    this.outputs.set(key, value.replace(/[\r\n]+/g, " "));
    this.writeFile(this.outputsPath, [...this.outputs].map(([k, v]) => `${k}=${v}\n`).join(""));
  }

  /** There is no summary page in a GitLab job: the file is published as a job artifact. */
  uploadSummary(path: string): void {
    if (!isAbsolute(path)) throw new Error(`the summary path must be absolute: ${path}`);
    this.info(`the Markdown report is at ${path} (publish it as a job artifact)`);
  }

  private clean(text: string): string {
    let out = neutralizeControl(text);
    for (const secret of this.secrets) out = out.split(secret).join("[masked]");
    return out;
  }
}

function place(at?: { path: string; line?: number }): string {
  if (at === undefined) return "";
  return `${at.path}${at.line === undefined ? "" : `:${at.line}`}: `;
}
