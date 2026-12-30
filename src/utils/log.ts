/**
 * Logging utilities that work well in both local and GitHub Actions environments
 */

import { AsyncLocalStorage } from "node:async_hooks";
import * as core from "@actions/core";
import { setLogger } from "@arkwarden/core/logger";
import { type AgentUsage, formatCostUsd } from "@arkwarden/models/usage";
import pc from "picocolors";
import { table } from "table";
import { defangRemoteImages } from "#app/mcp/remoteImages";
import { isGitHubActions, isInsideDocker } from "#app/utils/globals";
import { tableCell } from "#app/utils/markdownTable";
import { actionEnv, runnerEnv } from "#app/utils/processEnv";
import { redactSecrets } from "#app/utils/redact";

// --- log prefix via AsyncLocalStorage ---

type LogContext = { prefix: string };

const logContext = new AsyncLocalStorage<LogContext>();

/** run `fn` with every log line prefixed by `prefix` (e.g. "[task-label]") in magenta */
export function withLogPrefix<T>(prefix: string, fn: () => Promise<T>): Promise<T> {
  return logContext.run({ prefix }, fn);
}

function prefixLines(message: string): string {
  const ctx = logContext.getStore();
  if (!ctx) return message;
  const colored = `${pc.magenta(ctx.prefix)} `;
  return message
    .split("\n")
    .map((line) => `${colored}${line}`)
    .join("\n");
}

/** plain-text prefix (no ANSI) for GitHub Actions group names */
function prefixPlain(name: string): string {
  const ctx = logContext.getStore();
  if (!ctx) return name;
  return `${ctx.prefix} ${name}`;
}

// --- log sink ----------------------------------------------------------------

type LogSink = "actions" | "stderr";

let sink: LogSink = "actions";

/**
 * Route ALL log output to stderr instead of `@actions/core` (which writes to
 * stdout). Required before starting a stdio MCP server: stdout is the JSON-RPC
 * channel there, and a single stray diagnostic line corrupts the framing.
 * The GitHub Action path never calls this — its sink stays `@actions/core`.
 */
export function setLogSink(next: LogSink): void {
  sink = next;
}

/**
 * Break the framing of any line that the runner would read as a workflow command.
 *
 * The runner parses stdout line by line and `core.info` does not escape. A tool result that
 * spans several lines (a failing shell command echoing attacker-chosen text) could otherwise
 * carry `::save-state`, `::stop-commands::` or `::add-mask::`. The runner trims the line with
 * .NET's whitespace rules before it looks for `::`, so any Unicode whitespace may lead it, and
 * the legacy `##[` form is found ANYWHERE in a line. A zero-width space inside the marker
 * leaves the text readable and the line inert. Other mid-line `::` (`a::b`, an IPv6 address)
 * is not a command and stays as it was.
 */
export function neutraliseWorkflowCommands(text: string): string {
  return (
    text
      // biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters ARE the point — .NET trims them as whitespace
      .replace(/(^|[\r\n\u0085\u2028\u2029])([\s\u0085\u001c-\u001f]*)::/g, "$1$2:\u200b:")
      .replace(/##\[/g, "#\u200b#[")
  );
}

// the characters the runner (.NET) ends a line at
const TRAILING_PARTIAL_LINE = /[^\r\n\u0085\u2028\u2029]*$/;
const MAX_HELD_LINE = 64 * 1024;

/**
 * {@link neutraliseWorkflowCommands} for a raw stream (a subprocess's stdout) that arrives in
 * arbitrary chunks. A command can be split across chunks, so only COMPLETE lines are released;
 * the partial tail waits for its newline or for `flush()`. A line that never ends is released
 * past 64 KiB with a zero-width space at the cut, so no marker can straddle it: the runner sees
 * the joined line, and `#`/`:` either side of the cut must not rejoin into `##[` or `::`.
 */
export function neutralisingLineWriter(write: (text: string) => void): {
  push(chunk: string): void;
  flush(): void;
} {
  let pending = "";
  return {
    push(chunk) {
      pending += chunk;
      const start = pending.search(TRAILING_PARTIAL_LINE);
      if (start > 0) {
        write(neutraliseWorkflowCommands(pending.slice(0, start)));
        pending = pending.slice(start);
      }
      if (pending.length > MAX_HELD_LINE) {
        write(`${neutraliseWorkflowCommands(pending)}\u200b`);
        pending = "";
      }
    },
    flush() {
      if (pending) write(neutraliseWorkflowCommands(pending));
      pending = "";
    },
  };
}

/**
 * info-level line via the active sink.
 *
 * Scrub secret-shaped substrings here, at the single sink primitive, so redaction
 * is truly sink-independent. `formatArgs` already redacts the `info`/`success`/`debug`
 * lines, but `box`/`table`/`separator`/`group` build their content directly and reach
 * the sink through this function without passing through `formatArgs` — without this
 * pass a secret printed via `log.box(...)` would leak in cleartext on stderr/local.
 * `redactSecrets` is idempotent and allocation-light on the no-secret path, so the
 * double-pass on the already-redacted lines is cheap.
 */
function emitInfo(line: string): void {
  const safe = neutraliseWorkflowCommands(redactSecrets(line));
  if (sink === "stderr") {
    process.stderr.write(`${safe}\n`);
    return;
  }
  core.info(safe);
}

const isRunnerDebugEnabled = () => core.isDebug();

const isLocalDebugEnabled = () =>
  actionEnv.LOG_LEVEL === "debug" || runnerEnv.ACTIONS_STEP_DEBUG === "true";

const isDebugEnabled = () => isLocalDebugEnabled() || isRunnerDebugEnabled();

/** timestamp prefix for debug mode — empty string when debug is off */
function ts(): string {
  return isDebugEnabled() ? `[${new Date().toISOString()}] ` : "";
}

/**
 * Format arguments into a single string for logging.
 *
 * The joined line is passed through {@link redactSecrets} so secret-shaped
 * substrings are scrubbed regardless of the active sink — `core.setSecret` only masks
 * on the GitHub `actions` sink, leaving stderr (every stdio MCP server) and local dev
 * unmasked.
 */
function formatArgs(args: unknown[]): string {
  const joined = args
    .map((arg) => {
      if (typeof arg === "string") return arg;
      if (arg instanceof Error) return `${arg.message}\n${arg.stack}`;
      return JSON.stringify(arg);
    })
    .join(" ");
  return redactSecrets(joined);
}

/**
 * Start a collapsed group (GitHub Actions) or regular group (local)
 */
function startGroup(name: string): void {
  const prefixed = prefixPlain(name);
  if (sink === "stderr") {
    emitInfo(`▼ ${prefixed}`);
    return;
  }
  if (isGitHubActions) {
    core.startGroup(prefixed);
  } else {
    console.group(prefixed);
  }
}

/**
 * End a collapsed group
 */
function endGroup(): void {
  if (sink === "stderr") return;
  if (isGitHubActions) {
    core.endGroup();
  } else {
    console.groupEnd();
  }
}

/**
 * Run a callback within a collapsed group
 */
function group(name: string, fn: () => void): void {
  startGroup(name);
  fn();
  endGroup();
}

/**
 * Print a formatted box with text (for console output)
 */
function boxString(
  text: string,
  options?: {
    title?: string;
    maxWidth?: number;
    indent?: string;
    padding?: number;
  },
): string {
  const { title, maxWidth = 80, indent = "", padding = 1 } = options || {};

  const lines = text.trim().split("\n");
  const wrappedLines: string[] = [];

  for (const line of lines) {
    if (line.length <= maxWidth - padding * 2) {
      wrappedLines.push(line);
    } else {
      const words = line.split(" ");
      let currentLine = "";

      for (const word of words) {
        const testLine = currentLine ? `${currentLine} ${word}` : word;
        if (testLine.length <= maxWidth - padding * 2) {
          currentLine = testLine;
        } else {
          if (currentLine) {
            wrappedLines.push(currentLine);
            currentLine = "";
          }
          // wrap long words by breaking them into chunks
          const maxLineLength = maxWidth - padding * 2;
          let remainingWord = word;
          while (remainingWord.length > maxLineLength) {
            wrappedLines.push(remainingWord.substring(0, maxLineLength));
            remainingWord = remainingWord.substring(maxLineLength);
          }
          currentLine = remainingWord;
        }
      }

      if (currentLine) {
        wrappedLines.push(currentLine);
      }
    }
  }

  const maxLineLength = Math.max(...wrappedLines.map((line) => line.length));
  const contentBoxWidth = maxLineLength + padding * 2;

  // ensure box width is at least as wide as the title line when title exists
  const titleLineLength = title ? ` ${title} `.length : 0;
  const boxWidth = Math.max(contentBoxWidth, titleLineLength);

  let result = "";

  if (title) {
    const titleLine = ` ${title} `;
    const titlePadding = Math.max(0, boxWidth - titleLine.length);
    result += `${indent}┌${titleLine}${"─".repeat(titlePadding)}┐\n`;
  }

  if (!title) {
    result += `${indent}┌${"─".repeat(boxWidth)}┐\n`;
  }

  for (const line of wrappedLines) {
    const paddedLine = line.padEnd(maxLineLength);
    result += `${indent}│${" ".repeat(padding)}${paddedLine}${" ".repeat(padding)}│\n`;
  }

  result += `${indent}└${"─".repeat(boxWidth)}┘`;

  return result;
}

/**
 * Print a formatted box with text
 */
function box(
  text: string,
  options?: {
    title?: string;
    maxWidth?: number;
  },
): void {
  const boxContent = boxString(text, options);
  emitInfo(prefixLines(boxContent));
}

/**
 * Overwrite the job summary with the given text.
 * Skips if:
 * - Not in GitHub Actions
 * - Running inside Docker (CI tests inherit host env vars but can't access host paths)
 * - GITHUB_STEP_SUMMARY not set
 */
export async function writeSummary(text: string): Promise<void> {
  if (!isGitHubActions) return;

  // CI tests run in Docker with GITHUB_ACTIONS=true inherited from host,
  // but the GITHUB_STEP_SUMMARY path points to a host filesystem location
  // that doesn't exist inside the container
  if (isInsideDocker) return;

  if (!runnerEnv.GITHUB_STEP_SUMMARY) return;

  // LLM02: the job summary includes raw agent output — scrub secrets before it
  // lands in the durable GitHub Actions step summary. Idempotent + no-op on clean text.
  // it also renders images, and the model's final text reaches it without passing a write tool
  await core.summary.addRaw(defangRemoteImages(redactSecrets(text))).write({ overwrite: true });
}

/**
 * Print a formatted table using the table package
 */
function printTable(
  rows: Array<Array<{ data: string; header?: boolean } | string>>,
  options?: {
    title?: string;
  },
): void {
  const { title } = options || {};

  // Convert rows to string arrays for the table package
  const tableData = rows.map((row) =>
    row.map((cell) => {
      if (typeof cell === "string") {
        return cell;
      }
      return cell.data;
    }),
  );

  const formatted = table(tableData);

  if (title) {
    emitInfo(prefixLines(`\n${title}`));
  }
  emitInfo(prefixLines(`\n${formatted}\n`));
}

/**
 * Print a separator line
 */
function separator(length: number = 50): void {
  const separatorText = "─".repeat(length);
  emitInfo(prefixLines(separatorText));
}

/** Call each function argument, so its text is only built when it will be logged. */
function resolveLazy(args: unknown[]): unknown[] {
  return args.map((arg) => (typeof arg === "function" ? (arg as () => unknown)() : arg));
}

/**
 * Main logging utility object - import this once and access all utilities
 */
export const log = {
  /** Print info message */
  info: (...args: unknown[]): void => {
    emitInfo(prefixLines(`${ts()}${formatArgs(args)}`));
  },

  /** Print a warning message. Use only for warnings that should be displayed in the job summary. */
  warning: (...args: unknown[]): void => {
    if (sink === "stderr") {
      emitInfo(prefixLines(`${ts()}warning: ${formatArgs(args)}`));
      return;
    }
    core.warning(prefixLines(`${ts()}${formatArgs(args)}`));
  },

  /** Print an error message. Use only for errors that should be displayed in the job summary. */
  error: (...args: unknown[]): void => {
    if (sink === "stderr") {
      emitInfo(prefixLines(`${ts()}error: ${formatArgs(args)}`));
      return;
    }
    core.error(prefixLines(`${ts()}${formatArgs(args)}`));
  },

  /** Print success message */
  success: (...args: unknown[]): void => {
    emitInfo(prefixLines(`${ts()}» ${formatArgs(args)}`));
  },

  /**
   * Print debug message (only when debug mode is enabled). An argument that is a
   * function is called to produce its text, and only when the message will be
   * printed — pass `() => JSON.stringify(bigEvent)` so a large value is not
   * serialised on every call when debug is off.
   */
  debug: (...args: unknown[]): void => {
    if (sink === "actions" && isRunnerDebugEnabled()) {
      core.debug(prefixLines(formatArgs(resolveLazy(args))));
      return;
    }
    if (isLocalDebugEnabled()) {
      emitInfo(prefixLines(`${ts()}[DEBUG] ${formatArgs(resolveLazy(args))}`));
    }
  },

  /** Print a formatted box with text */
  box,

  /** Print a formatted table using the table package */
  table: printTable,

  /** Print a separator line */
  separator,

  /** Start a collapsed group (GitHub Actions) or regular group (local) */
  startGroup,

  /** End a collapsed group */
  endGroup,

  /** Run a callback within a collapsed group */
  group,

  /** Log tool call information to console with formatted output */
  toolCall: ({ toolName, input }: { toolName: string; input: unknown }): void => {
    const inputFormatted = formatJsonValue(input);
    const output = inputFormatted !== "{}" ? `» ${toolName}(${inputFormatted})` : `» ${toolName}()`;

    log.info(output.trimEnd());
  },
};

/**
 * Install this logger as the one the shared packages log through.
 *
 * `@arkwarden/core` exposes an injectable seam rather than importing a
 * logger, because a second consumer may not run in GitHub Actions at all — so
 * `retry`, `Timer`, `spawn`, `$` and the package-manager provisioning all call a
 * façade that forwards here. Without this line they fall back to core's silent
 * default (stderr for warnings and errors only) and their output would vanish
 * from the job log.
 *
 * It runs at import time, and this module is reached by every `#app/utils/cli`
 * import, so the seam is installed before anything has a chance to log. The
 * sink switch (`setLogSink("stderr")` for stdio MCP servers) applies to package
 * output too, because it is this object that does the writing.
 */
setLogger(log);

/**
 * Format a value as JSON, using compact format for simple values and pretty-printed for complex ones
 */
export function formatJsonValue(value: unknown): string {
  const compact = JSON.stringify(value);
  return compact.length > 80 || compact.includes("\n") ? JSON.stringify(value, null, 2) : compact;
}

/**
 * Format a multi-line string with proper indentation for tool call output
 * First line has the label, subsequent lines are indented 4 spaces
 */
export function formatIndentedField(label: string, content: string): string {
  if (!content.includes("\n")) {
    return `  ${label}: ${content}\n`;
  }

  const lines = content.split("\n");
  let formatted = `  ${label}: ${lines[0]}\n`;
  for (let i = 1; i < lines.length; i++) {
    formatted += `    ${lines[i]}\n`;
  }
  return formatted;
}

/**
 * format aggregated usage data as a markdown table for the GitHub step summary.
 *
 * columns mirror the per-run stdout token table emitted by `logTokenTable`
 * (Input / Cache Read / Cache Write / Output / Total / Cost ($)) so the job
 * summary and the in-run logs can be compared row-for-row.
 *
 * notes:
 *   - `AgentUsage.inputTokens` is the sum of non-cached input + cache read
 *     + cache write (set that way by both agent harnesses' `buildUsage`),
 *     so the non-cached Input column is recovered by subtracting cache fields.
 *   - `costUsd` is sourced from models.dev (OpenCode) or `total_cost_usd`
 *     (Claude CLI). absent rows show `—` so per-agent coverage is obvious.
 */
export function formatUsageSummary(entries: AgentUsage[]): string {
  if (entries.length === 0) return "";

  const header = "| Agent | Input | Cache Read | Cache Write | Output | Total | Cost ($) |";
  const separatorRow = "| --- | ---: | ---: | ---: | ---: | ---: | ---: |";
  const fmt = (n: number) => n.toLocaleString("en-US");

  const nonCachedInput = (e: AgentUsage): number =>
    Math.max(0, e.inputTokens - (e.cacheReadTokens ?? 0) - (e.cacheWriteTokens ?? 0));
  const totalFor = (e: AgentUsage): number =>
    nonCachedInput(e) + (e.cacheReadTokens ?? 0) + (e.cacheWriteTokens ?? 0) + e.outputTokens;
  const costCell = (e: AgentUsage): string =>
    typeof e.costUsd === "number" && e.costUsd > 0 ? formatCostUsd(e.costUsd) : "—";

  const rows = entries.map(
    (e) =>
      `| ${tableCell(e.agent)} | ${fmt(nonCachedInput(e))} | ${fmt(e.cacheReadTokens ?? 0)} | ${fmt(e.cacheWriteTokens ?? 0)} | ${fmt(e.outputTokens)} | ${fmt(totalFor(e))} | ${costCell(e)} |`,
  );

  const totalsRows: string[] = [];
  if (entries.length > 1) {
    const totalInput = entries.reduce((sum, e) => sum + nonCachedInput(e), 0);
    const totalOutput = entries.reduce((sum, e) => sum + e.outputTokens, 0);
    const totalCacheRead = entries.reduce((sum, e) => sum + (e.cacheReadTokens ?? 0), 0);
    const totalCacheWrite = entries.reduce((sum, e) => sum + (e.cacheWriteTokens ?? 0), 0);
    const grandTotal = totalInput + totalCacheRead + totalCacheWrite + totalOutput;
    const totalCostUsd = entries.reduce((sum, e) => sum + (e.costUsd ?? 0), 0);
    const totalCostCell = totalCostUsd > 0 ? `**${formatCostUsd(totalCostUsd)}**` : "—";
    totalsRows.push(
      `| **Total** | **${fmt(totalInput)}** | **${fmt(totalCacheRead)}** | **${fmt(totalCacheWrite)}** | **${fmt(totalOutput)}** | **${fmt(grandTotal)}** | ${totalCostCell} |`,
    );
  }

  return [
    "<details>",
    "<summary>Usage</summary>",
    "",
    header,
    separatorRow,
    ...rows,
    ...totalsRows,
    "",
    "</details>",
  ].join("\n");
}
