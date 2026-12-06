// SPDX-License-Identifier: AGPL-3.0-or-later

import { isAbsolute } from "node:path";
import type { CiLog } from "#app/host/types";

/**
 * Azure Pipelines logging commands. The agent scans a step's stdout for `##vso[area.action
 * props]message` and acts on it.
 * Source: "Logging commands", learn.microsoft.com/azure/devops/pipelines/scripts/logging-commands,
 * read 2026-12-06. Escaping follows that page's "Special characters in values" table, which
 * quotes the agent's CommandStringConvertor: `%` becomes `%AZP25`, then CR, LF, and in a
 * property value also `;` and `]`.
 */

function escapeData(value: string): string {
  return value.replace(/%/g, "%AZP25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

function escapeProperty(value: string): string {
  return escapeData(value).replace(/;/g, "%3B").replace(/]/g, "%5D");
}

/**
 * Text from a pull request, a finding or a tool is printed into the log. If it carried a
 * `##vso[` or `##[` sequence the agent would run it as a command (set a variable, mask or
 * unmask, complete the task as succeeded). A plain space after every `#` that starts such a
 * marker stops the agent matching it: a visible character, not a zero-width one the agent might
 * strip, and matched without regard to case or to spaces before the bracket.
 */
export function neutralizeCommands(text: string): string {
  return text.replace(/#(?=#\s*(?:vso)?\[)/gi, "# ");
}

export function vsoCommand(
  command: string,
  properties: Readonly<Record<string, string | number | boolean | undefined>>,
  message: string,
): string {
  const props = Object.entries(properties)
    .filter((entry): entry is [string, string | number | boolean] => entry[1] !== undefined)
    .map(([key, value]) => `${key}=${escapeProperty(String(value))};`)
    .join("");
  return `##vso[${command}${props === "" ? "" : ` ${props}`}]${escapeData(message)}`;
}

const VARIABLE_NAME = /^[A-Za-z0-9_.]+$/;

export class AzureDevOpsLog implements CiLog {
  private readonly write: (line: string) => void;

  constructor(write: (line: string) => void = (line) => console.log(line)) {
    this.write = write;
  }

  info(message: string): void {
    this.write(neutralizeCommands(message));
  }

  warning(message: string, at?: { path: string; line?: number }): void {
    this.write(vsoCommand("task.logissue", issueProps("warning", at), message));
  }

  error(message: string, at?: { path: string; line?: number }): void {
    this.write(vsoCommand("task.logissue", issueProps("error", at), message));
  }

  setSecret(value: string): void {
    // An empty value would register nothing and print a confusing line.
    if (value !== "") this.write(vsoCommand("task.setsecret", {}, value));
  }

  /**
   * `isOutput=true` makes the value readable by later jobs as `$(<stepName>.<name>)`, the
   * counterpart of a GitHub step output (`findings-gate`, `policy-gate`, `result`). A pipeline
   * variable name holds letters, digits, `_` and `.` only, so a hyphen becomes an underscore:
   * `policy-gate` is read back as `policy_gate`.
   */
  setOutput(name: string, value: string): void {
    const variable = name.replace(/-/g, "_");
    if (!VARIABLE_NAME.test(variable))
      throw new Error(`not a valid pipeline variable name: ${name}`);
    this.write(vsoCommand("task.setvariable", { variable, isOutput: true }, value));
  }

  uploadSummary(path: string): void {
    if (!isAbsolute(path)) throw new Error(`the summary path must be absolute: ${path}`);
    this.write(vsoCommand("task.uploadsummary", {}, path));
  }
}

function issueProps(type: "warning" | "error", at?: { path: string; line?: number }) {
  return { type, sourcepath: at?.path, linenumber: at?.line };
}
