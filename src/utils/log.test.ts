import * as core from "@actions/core";
import type { AgentUsage } from "@arkwarden/models/usage";
import pc from "picocolors";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatIndentedField,
  formatJsonValue,
  formatUsageSummary,
  log,
  neutralisingLineWriter,
  setLogSink,
  withLogPrefix,
  writeSummary,
} from "#app/utils/log";
import { _resetRegisteredSecrets, registerSecret } from "#app/utils/redact";

const coreMock = vi.hoisted(() => {
  const summary = {
    addRaw: vi.fn(),
    write: vi.fn(),
  };
  summary.addRaw.mockReturnValue(summary);
  summary.write.mockResolvedValue(summary);
  return {
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    notice: vi.fn(),
    isDebug: vi.fn(() => false),
    startGroup: vi.fn(),
    endGroup: vi.fn(),
    summary,
  };
});

vi.mock("@actions/core", () => coreMock);

const globalsState = vi.hoisted(() => ({ isGitHubActions: false, isInsideDocker: false }));

vi.mock("#app/utils/globals", () => ({
  get isGitHubActions() {
    return globalsState.isGitHubActions;
  },
  get isInsideDocker() {
    return globalsState.isInsideDocker;
  },
}));

function lastInfoMessage(): string {
  const call = vi.mocked(core.info).mock.calls.at(-1);
  if (!call) throw new Error("expected core.info to have been called");
  return call[0];
}

afterEach(() => {
  vi.clearAllMocks();
  // clearAllMocks keeps mockReturnValue overrides — restore the default
  coreMock.isDebug.mockReturnValue(false);
  vi.unstubAllEnvs();
  globalsState.isGitHubActions = false;
  globalsState.isInsideDocker = false;
});

describe("log.info / warning / error / success", () => {
  it("joins string, object, and Error arguments into one line", () => {
    vi.stubEnv("LOG_LEVEL", "");
    vi.stubEnv("ACTIONS_STEP_DEBUG", "");
    const error = new Error("kaboom");
    log.info("hello", { a: 1 }, error);

    const message = lastInfoMessage();
    expect(message).toContain("hello");
    expect(message).toContain('{"a":1}');
    expect(message).toContain("kaboom");
    expect(message).toContain(`${error.stack}`);
  });

  it("routes warnings and errors to the matching core methods", () => {
    vi.stubEnv("LOG_LEVEL", "");
    vi.stubEnv("ACTIONS_STEP_DEBUG", "");
    log.warning("careful");
    log.error("broken");
    expect(core.warning).toHaveBeenCalledWith("careful");
    expect(core.error).toHaveBeenCalledWith("broken");
  });

  it("prefixes success messages with a chevron", () => {
    vi.stubEnv("LOG_LEVEL", "");
    vi.stubEnv("ACTIONS_STEP_DEBUG", "");
    log.success("done");
    expect(lastInfoMessage()).toBe("» done");
  });

  it("adds an ISO timestamp when debug mode is enabled", () => {
    vi.stubEnv("LOG_LEVEL", "debug");
    log.info("timed");
    expect(lastInfoMessage()).toMatch(/^\[\d{4}-\d{2}-\d{2}T.*\] timed$/);
  });
});

describe("withLogPrefix", () => {
  it("prefixes every line of a multi-line message in magenta", async () => {
    vi.stubEnv("LOG_LEVEL", "");
    vi.stubEnv("ACTIONS_STEP_DEBUG", "");
    await withLogPrefix("[task]", async () => {
      log.info("line one\nline two");
    });

    const message = lastInfoMessage();
    const lines = message.split("\n");
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).toContain(`${pc.magenta("[task]")} `);
    }
  });

  it("does not prefix messages logged outside the context", () => {
    vi.stubEnv("LOG_LEVEL", "");
    vi.stubEnv("ACTIONS_STEP_DEBUG", "");
    log.info("plain");
    expect(lastInfoMessage()).toBe("plain");
  });
});

describe("log.debug", () => {
  it("uses core.debug when the runner debug flag is on", () => {
    vi.mocked(core.isDebug).mockReturnValue(true);
    log.debug("runner-debug");
    expect(core.debug).toHaveBeenCalledWith("runner-debug");
    expect(core.info).not.toHaveBeenCalled();
  });

  it("falls back to core.info with a [DEBUG] marker when LOG_LEVEL=debug", () => {
    vi.stubEnv("LOG_LEVEL", "debug");
    log.debug("local-debug");
    expect(core.debug).not.toHaveBeenCalled();
    expect(lastInfoMessage()).toMatch(/\[DEBUG\] local-debug$/);
  });

  it("also honors ACTIONS_STEP_DEBUG=true for local debug", () => {
    vi.stubEnv("LOG_LEVEL", "");
    vi.stubEnv("ACTIONS_STEP_DEBUG", "true");
    log.debug("step-debug");
    expect(lastInfoMessage()).toMatch(/\[DEBUG\] step-debug$/);
  });

  it("only builds a lazy message when debug mode will print it", () => {
    const build = vi.fn(() => "expensive");
    vi.stubEnv("LOG_LEVEL", "");
    vi.stubEnv("ACTIONS_STEP_DEBUG", "");
    log.debug(build);
    expect(build).not.toHaveBeenCalled();

    vi.stubEnv("LOG_LEVEL", "debug");
    log.debug(build);
    expect(build).toHaveBeenCalledTimes(1);
    expect(lastInfoMessage()).toMatch(/\[DEBUG\] expensive$/);
  });

  it("is silent when no debug mode is enabled", () => {
    vi.stubEnv("LOG_LEVEL", "");
    vi.stubEnv("ACTIONS_STEP_DEBUG", "");
    log.debug("quiet");
    expect(core.debug).not.toHaveBeenCalled();
    expect(core.info).not.toHaveBeenCalled();
  });
});

describe("groups", () => {
  it("uses core groups in GitHub Actions, with the plain prefix", async () => {
    globalsState.isGitHubActions = true;
    await withLogPrefix("[task]", async () => {
      log.startGroup("setup");
    });
    log.endGroup();
    expect(core.startGroup).toHaveBeenCalledWith("[task] setup");
    expect(core.endGroup).toHaveBeenCalled();
  });

  it("uses console groups locally", () => {
    const groupSpy = vi.spyOn(console, "group").mockImplementation(() => {});
    const groupEndSpy = vi.spyOn(console, "groupEnd").mockImplementation(() => {});

    log.startGroup("local");
    log.endGroup();

    expect(groupSpy).toHaveBeenCalledWith("local");
    expect(groupEndSpy).toHaveBeenCalled();
    groupSpy.mockRestore();
    groupEndSpy.mockRestore();
  });

  it("log.group runs the callback between start and end", () => {
    globalsState.isGitHubActions = true;
    const fn = vi.fn(() => {
      expect(core.startGroup).toHaveBeenCalled();
      expect(core.endGroup).not.toHaveBeenCalled();
    });
    log.group("wrapped", fn);
    expect(fn).toHaveBeenCalled();
    expect(core.endGroup).toHaveBeenCalled();
  });
});

describe("log.box", () => {
  it("draws a box with a title line", () => {
    log.box("hello", { title: "Greeting" });
    const message = lastInfoMessage();
    expect(message).toContain("┌ Greeting ");
    expect(message).toContain("│ hello");
    expect(message).toContain("└");
  });

  it("draws a box without a title", () => {
    log.box("hello");
    const message = lastInfoMessage();
    expect(message).toMatch(/┌─+┐/);
    expect(message).toContain("│ hello │");
  });

  it("wraps long lines at maxWidth", () => {
    log.box("alpha beta gamma delta", { maxWidth: 14 });
    const message = lastInfoMessage();
    const contentLines = message.split("\n").filter((line) => line.startsWith("│"));
    expect(contentLines.length).toBeGreaterThan(1);
    for (const line of contentLines) {
      expect(line.length).toBeLessThanOrEqual(14 + 2);
    }
  });

  it("breaks words longer than the box width into chunks", () => {
    log.box("abcdefghijklmnopqrstuvwxyz", { maxWidth: 12 });
    const message = lastInfoMessage();
    expect(message).toContain("abcdefghij");
    expect(message).toContain("klmnopqrst");
    expect(message).toContain("uvwxyz");
  });

  it("handles a word that splits into exact chunks with no remainder", () => {
    // 20 chars with maxWidth 12 (padding 1) → two exact 10-char chunks
    log.box("abcdefghijklmnopqrst", { maxWidth: 12 });
    const message = lastInfoMessage();
    const contentLines = message.split("\n").filter((line) => line.startsWith("│"));
    expect(contentLines).toHaveLength(2);
    expect(message).toContain("abcdefghij");
    expect(message).toContain("klmnopqrst");
  });

  it("drops a trailing empty word left over after wrapping", () => {
    // the inner line ends with a space: the final empty word forces a wrap
    // that leaves nothing to flush after the loop
    log.box("abcdefghij \nnext", { maxWidth: 12 });
    const message = lastInfoMessage();
    const contentLines = message.split("\n").filter((line) => line.startsWith("│"));
    expect(contentLines).toHaveLength(2);
    expect(message).toContain("abcdefghij");
    expect(message).toContain("next");
  });
});

describe("log.table", () => {
  it("renders header objects and plain string cells", () => {
    log.table([
      [{ data: "Name", header: true }, "Value"],
      ["tokens", "42"],
    ]);
    const message = lastInfoMessage();
    expect(message).toContain("Name");
    expect(message).toContain("tokens");
    expect(message).toContain("42");
  });

  it("prints the title before the table when provided", () => {
    log.table([["only"]], { title: "Usage" });
    const calls = vi.mocked(core.info).mock.calls.map((call) => call[0]);
    expect(calls.some((message) => message.includes("Usage"))).toBe(true);
    expect(calls).toHaveLength(2);
  });
});

describe("log.separator", () => {
  it("prints 50 dashes by default", () => {
    log.separator();
    expect(lastInfoMessage()).toBe("─".repeat(50));
  });

  it("honors a custom length", () => {
    log.separator(3);
    expect(lastInfoMessage()).toBe("───");
  });
});

describe("log.toolCall", () => {
  it("renders empty input as a bare call", () => {
    vi.stubEnv("LOG_LEVEL", "");
    vi.stubEnv("ACTIONS_STEP_DEBUG", "");
    log.toolCall({ toolName: "Read", input: {} });
    expect(lastInfoMessage()).toBe("» Read()");
  });

  it("renders compact JSON input inline", () => {
    vi.stubEnv("LOG_LEVEL", "");
    vi.stubEnv("ACTIONS_STEP_DEBUG", "");
    log.toolCall({ toolName: "Read", input: { file: "a.ts" } });
    expect(lastInfoMessage()).toBe('» Read({"file":"a.ts"})');
  });
});

describe("writeSummary", () => {
  it("does nothing outside GitHub Actions", async () => {
    await writeSummary("text");
    expect(coreMock.summary.addRaw).not.toHaveBeenCalled();
  });

  it("does nothing inside Docker even in GitHub Actions", async () => {
    globalsState.isGitHubActions = true;
    globalsState.isInsideDocker = true;
    await writeSummary("text");
    expect(coreMock.summary.addRaw).not.toHaveBeenCalled();
  });

  it("does nothing when GITHUB_STEP_SUMMARY is unset", async () => {
    globalsState.isGitHubActions = true;
    vi.stubEnv("GITHUB_STEP_SUMMARY", "");
    await writeSummary("text");
    expect(coreMock.summary.addRaw).not.toHaveBeenCalled();
  });

  it("overwrites the job summary when fully configured", async () => {
    globalsState.isGitHubActions = true;
    vi.stubEnv("GITHUB_STEP_SUMMARY", "/tmp/summary.md");
    await writeSummary("# report");
    expect(coreMock.summary.addRaw).toHaveBeenCalledWith("# report");
    expect(coreMock.summary.write).toHaveBeenCalledWith({ overwrite: true });
  });
});

describe("writeSummary with a remote image", () => {
  it("writes it as text", async () => {
    globalsState.isGitHubActions = true;
    vi.stubEnv("GITHUB_STEP_SUMMARY", "/tmp/summary.md");
    await writeSummary('![a](https://example.test/p) <img src="https://example.test/q">');
    expect(coreMock.summary.addRaw).toHaveBeenCalledWith(
      '\\![a](https://example.test/p) &lt;img src="https://example.test/q">',
    );
  });
});

describe("formatJsonValue", () => {
  it("uses compact JSON for short values", () => {
    expect(formatJsonValue({ a: 1 })).toBe('{"a":1}');
  });

  it("pretty-prints values whose compact form exceeds 80 chars", () => {
    const value = { key: "x".repeat(100) };
    expect(formatJsonValue(value)).toBe(JSON.stringify(value, null, 2));
  });
});

describe("formatIndentedField", () => {
  it("renders single-line content inline", () => {
    expect(formatIndentedField("label", "value")).toBe("  label: value\n");
  });

  it("indents continuation lines by four spaces", () => {
    expect(formatIndentedField("label", "first\nsecond\nthird")).toBe(
      "  label: first\n    second\n    third\n",
    );
  });
});

describe("formatUsageSummary", () => {
  it("returns an empty string for no entries", () => {
    expect(formatUsageSummary([])).toBe("");
  });

  it("renders a single row without a totals row, recovering non-cached input", () => {
    const entries: AgentUsage[] = [
      {
        agent: "claude",
        inputTokens: 1500,
        outputTokens: 200,
        cacheReadTokens: 400,
        cacheWriteTokens: 100,
        costUsd: 0.5,
      },
    ];
    const summary = formatUsageSummary(entries);
    expect(summary).toContain("| claude | 1,000 | 400 | 100 | 200 | 1,700 | 0.5000 |");
    expect(summary).not.toContain("**Total**");
    expect(summary).toContain("<details>");
  });

  it("shows an em dash for missing or zero cost and clamps negative non-cached input", () => {
    const entries: AgentUsage[] = [
      // cache fields exceed inputTokens — non-cached input must clamp to 0
      { agent: "weird", inputTokens: 100, outputTokens: 10, cacheReadTokens: 300 },
    ];
    const summary = formatUsageSummary(entries);
    expect(summary).toContain("| weird | 0 | 300 | 0 | 10 | 310 | — |");
  });

  it("adds a bold totals row when there are multiple entries", () => {
    const entries: AgentUsage[] = [
      { agent: "a", inputTokens: 1000, outputTokens: 100, costUsd: 0.25 },
      {
        agent: "b",
        inputTokens: 2000,
        outputTokens: 200,
        cacheReadTokens: 500,
        cacheWriteTokens: 250,
        costUsd: 0.75,
      },
    ];
    const summary = formatUsageSummary(entries);
    expect(summary).toContain(
      "| **Total** | **2,250** | **500** | **250** | **300** | **3,300** | **1.0000** |",
    );
  });

  it("shows an em dash in the totals row when no entry has a cost", () => {
    const entries: AgentUsage[] = [
      { agent: "a", inputTokens: 10, outputTokens: 1 },
      { agent: "b", inputTokens: 20, outputTokens: 2 },
    ];
    const summary = formatUsageSummary(entries);
    expect(summary).toContain("| **Total** | **30** | **0** | **0** | **3** | **33** | — |");
  });
});
/**
 * Redaction AT THE SINK.
 *
 * `redact.test.ts` proves `redactSecrets` recognises the token shapes. It cannot
 * prove the logger calls it — the whole `redactSecrets` module could be unwired
 * from `log.ts` with that suite still green, which is precisely the leak the
 * module exists to prevent: `core.setSecret` masks only the GitHub `actions`
 * sink, so every stdio MCP server (`setLogSink("stderr")`) and local dev would
 * print the secret in cleartext.
 *
 * So these assert the wiring, on both sinks and through every path that reaches
 * one — including `box`, which builds its content directly and never passes
 * through `formatArgs`.
 */
describe("log — secret redaction is applied at the sink (not just available)", () => {
  const TOKEN = "ghs_0123456789abcdefABCDEF";

  afterEach(() => {
    setLogSink("actions");
    _resetRegisteredSecrets();
  });

  it("masks a token on the actions sink", () => {
    log.info(`cloning with ${TOKEN}`);
    expect(lastInfoMessage()).toBe("cloning with ghs_***");
  });

  it("masks a token on the stderr sink — the one core.setSecret never covers", () => {
    const written: string[] = [];
    const spy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: string | Uint8Array) => {
        written.push(String(chunk));
        return true;
      });
    setLogSink("stderr");

    log.info(`cloning with ${TOKEN}`);

    spy.mockRestore();
    expect(written.join("")).toContain("ghs_***");
    expect(written.join(""), "the raw token reached stderr in cleartext").not.toContain(TOKEN);
  });

  it("masks a secret dumped as an object, by property NAME as well as shape", () => {
    // The stray `log.debug(env)` this module was written for: an opaque value under
    // a sensitive key has no recognisable shape, so only the name check catches it.
    log.info({ GITHUB_TOKEN: "an-opaque-value-with-no-shape" });
    expect(lastInfoMessage()).toContain('"GITHUB_TOKEN":"***"');
    expect(lastInfoMessage()).not.toContain("an-opaque-value-with-no-shape");
  });

  it("masks through box, which bypasses formatArgs entirely", () => {
    log.box(`token ${TOKEN}`);
    const printed = vi
      .mocked(core.info)
      .mock.calls.map((c) => c[0])
      .join("\n");
    expect(printed).not.toContain(TOKEN);
    expect(printed).toContain("ghs_***");
  });

  it("masks warnings and errors, which route to their own core methods", () => {
    log.warning(`bad token ${TOKEN}`);
    log.error(`bad token ${TOKEN}`);
    expect(vi.mocked(core.warning).mock.calls.at(-1)?.[0]).toBe("bad token ghs_***");
    expect(vi.mocked(core.error).mock.calls.at(-1)?.[0]).toBe("bad token ghs_***");
  });

  it("masks a registered literal of any shape, on any sink", () => {
    // The minted managed-proxy token is registered rather than shape-matched.
    registerSecret("opaque-minted-credential");
    log.info("using opaque-minted-credential now");
    expect(lastInfoMessage()).toBe("using *** now");
  });

  it("masks the job summary — a durable artifact, not a scrollback line", async () => {
    globalsState.isGitHubActions = true;
    vi.stubEnv("GITHUB_STEP_SUMMARY", "/tmp/step-summary");
    await writeSummary(`run used ${TOKEN}`);
    expect(vi.mocked(core.summary.addRaw).mock.calls.at(-1)?.[0]).toBe("run used ghs_***");
  });
});

describe("workflow-command neutralising at the info sink", () => {
  const COMMANDS = [
    "::save-state name=arkwarden_temp_dir::/tmp/arkwarden-x",
    "::stop-commands::abc",
    "::error::fake",
    "##[error]fake",
  ];

  it.each(COMMANDS)("keeps a leading %s line from reaching stdout as a runner command", (cmd) => {
    log.info(`tool error\n${cmd}\nmore`);
    const lines = lastInfoMessage().split("\n");
    for (const line of lines) expect(line.trimStart()).not.toMatch(/^(::|##\[)/);
    expect(lines).toHaveLength(3);
    // the text is still readable in the log, only the command framing is broken
    expect(lastInfoMessage()).toContain(cmd.slice(3));
  });

  it("also neutralises a command after a bare carriage return or leading whitespace", () => {
    log.info("a\r::save-state name=x::y\n   ::warning::z");
    for (const line of lastInfoMessage().split(/\r\n|\r|\n/)) {
      expect(line.trimStart()).not.toMatch(/^(::|##\[)/);
    }
  });

  it("neutralises a command behind any leading whitespace and a legacy form anywhere in a line", () => {
    const hostile = [
      " ::save-state name=x::y",
      "\u00a0::add-mask::secret",
      "\u0085::stop-commands::t",
      "\r\n\t ::warning::z",
      "foo ##[set-output name=x;]y",
      "##[a] and ##[b]",
    ];
    log.info(hostile.join("\n"));
    const out = lastInfoMessage();
    for (const line of out.split(/[\r\n\u0085\u2028\u2029]/)) {
      expect(line.trim()).not.toMatch(/^::/);
      expect(line.trimStart()).not.toMatch(/^::/);
    }
    expect(out).not.toContain("##[");
    expect(out).toContain("set-output name=x;]y");
  });

  it("leaves ordinary text, mid-line colons and IPv6 addresses untouched", () => {
    log.info("ping ::1 and a::b and 'x ::y'");
    expect(lastInfoMessage()).toBe("ping ::1 and a::b and 'x ::y'");
  });
});

describe("neutralisingLineWriter", () => {
  function collect() {
    const out: string[] = [];
    return { out, w: neutralisingLineWriter((text) => out.push(text)) };
  }

  it("passes complete lines through at once, neutralised", () => {
    const { out, w } = collect();
    w.push("building\n::save-state name=a::b\n");
    expect(out.join("")).toBe("building\n:\u200b:save-state name=a::b\n");
  });

  it("sees a command split across chunks, and holds a partial line until flush", () => {
    const { out, w } = collect();
    w.push("x\n:");
    w.push(":save-state name=a::b");
    expect(out.join("")).toBe("x\n");
    w.flush();
    expect(out.join("")).toBe("x\n:\u200b:save-state name=a::b");
  });

  it("does not hold an endless line back, and still never lets a split marker through", () => {
    const { out, w } = collect();
    w.push(`${"a".repeat(70_000)}#`);
    w.push("#[error]x\n");
    expect(out.join("")).not.toContain("##[");
  });

  it.each([
    ["a legacy marker", `${"a".repeat(70_000)}##[error]x\n`, "##["],
    [
      "a line-start command after long whitespace",
      `${" ".repeat(70_000)}::save-state name=a::b\n`,
      " ::save-state",
    ],
  ])("never lets the 64 KiB cut split %s", (_label, text, marker) => {
    for (let cut = text.length - 12; cut <= text.length - 2; cut++) {
      const { out, w } = collect();
      w.push(text.slice(0, cut));
      w.push(text.slice(cut));
      w.flush();
      expect(out.join("")).not.toContain(marker);
    }
  });
});
