/**
 * The prep phase's orchestration — specifically its clean-up contract.
 *
 * The two prep STEPS have their own suites; `runPrepPhase` had none, and it is
 * the part that touches the customer's checkout. Prep is non-mutating by
 * contract, but frozen installs run package lifecycle scripts that rewrite
 * tracked generated files (#906), and the resulting dirt makes `checkout_pr`
 * refuse. So the phase snapshots tracked dirt BEFORE running anything and
 * restores only what it caused.
 *
 * The failure mode that matters is the destructive one: `git restore` on a path
 * the user had already modified would silently discard their uncommitted work.
 * These assert the exact argv handed to git, because that is where that bug
 * would live.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { InstallNotRunError } from "#app/prep/treeGuard";
import type { PrepDefinition, PrepResult } from "#app/prep/types";

const { spawnMock, steps, logMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  steps: [] as PrepDefinition[],
  logMock: { debug: vi.fn(), info: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

// The registered step list is module-private and captured once at import time,
// so each stand-in has to be a STABLE object that delegates to whatever the
// current test put in `steps` — swapping the array entry alone would not be seen.
const delegate = (index: number): PrepDefinition => ({
  get name() {
    return steps[index]?.name ?? `step-${index}`;
  },
  shouldRun: () => steps[index]!.shouldRun(),
  run: (options) => steps[index]!.run(options),
});

vi.mock("#app/prep/installNodeDependencies", () => ({
  installNodeDependencies: delegate(0),
}));
vi.mock("#app/prep/installPythonDependencies", () => ({
  installPythonDependencies: delegate(1),
}));
// The engine's own git goes through gitExecAsync (program pins, driver neutralisation,
// restricted env). This stand-in records the call as `{ args, ...options }` on spawnMock and
// maps the {exitCode, stdout, stderr} answer onto gitExecAsync's resolve/throw contract.
vi.mock("#app/utils/gitExec", () => ({
  gitExecAsync: async (args: string[], options: Record<string, unknown> = {}) => {
    const result = (await spawnMock({ args, ...options })) as {
      exitCode: number;
      stdout: string;
      stderr: string;
    };
    if (result.exitCode !== 0) {
      throw new Error(`Command failed with exit code ${result.exitCode}: ${result.stderr}`);
    }
    return result.stdout;
  },
}));
vi.mock("#app/utils/cli", () => ({ log: logMock }));

const { runPrepPhase } = await import("#app/prep/index");

const OPTIONS = { ignoreScripts: true, installIn: "host", binDir: "/tmp/bin" } as const;

const nodeResult = (over: Partial<PrepResult> = {}): PrepResult =>
  ({
    language: "node",
    packageManager: "npm",
    dependenciesInstalled: true,
    issues: [],
    ...over,
  }) as PrepResult;

/** A prep step that reports it ran and records the options it was handed. */
function fakeStep(name: string, over: Partial<PrepDefinition> = {}): PrepDefinition {
  return {
    name,
    shouldRun: async () => true,
    run: async () => nodeResult(),
    ...over,
  };
}

/** Queue the `git diff --name-only -z HEAD` answers, in call order. Written
 *  newline-separated here for readability; git's `-z` output is NUL-separated. */
function gitDiffReturns(...stdouts: string[]): void {
  let call = 0;
  spawnMock.mockImplementation(async (opts: { args: string[] }) => {
    if (opts.args[0] === "diff") {
      const stdout = (stdouts[Math.min(call++, stdouts.length - 1)] ?? "").replaceAll("\n", "\0");
      return { exitCode: 0, stdout, stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  });
}

const restoreCalls = () =>
  spawnMock.mock.calls.filter((c) => (c[0] as { args: string[] }).args[0] === "restore");

/** argv of the nth recorded spawn — throws (rather than short-circuiting to
 *  undefined) when the call never happened, so a missing call fails loudly. */
function argvOf(calls: unknown[][], index: number): string[] {
  const call = calls[index];
  if (!call) throw new Error(`expected a spawn call at index ${index}`);
  return (call[0] as { args: string[] }).args;
}

beforeEach(() => {
  vi.clearAllMocks();
  steps.length = 0;
  steps.push(fakeStep("node"), fakeStep("python"));
  gitDiffReturns("", "");
});

describe("runPrepPhase — step orchestration", () => {
  it("runs each applicable step in order and returns their results", async () => {
    const order: string[] = [];
    steps[0] = fakeStep("node", {
      run: async () => {
        order.push("node");
        return nodeResult();
      },
    });
    steps[1] = fakeStep("python", {
      run: async () => {
        order.push("python");
        return nodeResult({ dependenciesInstalled: false });
      },
    });

    const results = await runPrepPhase(OPTIONS);

    expect(order).toEqual(["node", "python"]);
    expect(results).toHaveLength(2);
  });

  it("never runs a step whose shouldRun says it does not apply", async () => {
    const run = vi.fn(async () => nodeResult());
    steps[0] = fakeStep("node", { shouldRun: async () => false, run });
    steps[1] = fakeStep("python", { shouldRun: async () => false, run });

    expect(await runPrepPhase(OPTIONS)).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it("passes the caller's options through to each step untouched", async () => {
    // `ignoreScripts` is the switch that stops npm lifecycle scripts executing
    // with the shell disabled; losing it here would reopen that hole silently.
    const seen: unknown[] = [];
    steps[0] = fakeStep("node", {
      run: async (o) => {
        seen.push(o);
        return nodeResult();
      },
    });
    steps[1] = fakeStep("python", { shouldRun: async () => false });

    await runPrepPhase(OPTIONS);

    expect(seen).toEqual([OPTIONS]);
  });

  it("surfaces a step's first issue as a warning without failing the phase", async () => {
    steps[0] = fakeStep("node", {
      run: async () => nodeResult({ dependenciesInstalled: false, issues: ["lockfile mismatch"] }),
    });
    steps[1] = fakeStep("python", { shouldRun: async () => false });

    const results = await runPrepPhase(OPTIONS);

    expect(results).toHaveLength(1);
    expect(logMock.warning.mock.calls.flat().join(" ")).toContain("lockfile mismatch");
  });
});

describe("runPrepPhase — restores only the dirt prep caused", () => {
  it("restores a tracked file a lifecycle script rewrote", async () => {
    gitDiffReturns("", "src/mockServiceWorker.js\n");

    await runPrepPhase(OPTIONS);

    expect(restoreCalls()).toHaveLength(1);
    expect(argvOf(restoreCalls(), 0)).toEqual([
      "restore",
      "--staged",
      "--worktree",
      "--",
      "src/mockServiceWorker.js",
    ]);
  });

  it("NEVER restores a path that was already dirty before prep ran", async () => {
    // This is the destructive bug: the user has uncommitted work in
    // `src/app.ts`; discarding it would be silent, unrecoverable data loss.
    gitDiffReturns("src/app.ts\n", "src/app.ts\nsrc/generated.js\n");

    await runPrepPhase(OPTIONS);

    const args = argvOf(restoreCalls(), 0);
    expect(args).toContain("src/generated.js");
    expect(args, "prep discarded the user's own uncommitted changes").not.toContain("src/app.ts");
  });

  it("does not invoke git restore at all when prep dirtied nothing", async () => {
    gitDiffReturns("src/app.ts\n", "src/app.ts\n");

    await runPrepPhase(OPTIONS);

    expect(restoreCalls()).toEqual([]);
  });

  it("snapshots BEFORE the first step runs, not after", async () => {
    // Snapshotting afterwards would classify prep's own dirt as pre-existing and
    // leave the checkout dirty — `checkout_pr` then refuses for the whole run.
    const callsAtStepTime: string[][] = [];
    steps[0] = fakeStep("node", {
      run: async () => {
        callsAtStepTime.push(...spawnMock.mock.calls.map((c) => (c[0] as { args: string[] }).args));
        return nodeResult();
      },
    });
    steps[1] = fakeStep("python", { shouldRun: async () => false });

    await runPrepPhase(OPTIONS);

    expect(callsAtStepTime[0]).toEqual(["diff", "--name-only", "--relative", "-z", "HEAD"]);
  });

  it("leaves untracked output alone — node_modules is not prep's mess to clean", async () => {
    // `git diff --name-only HEAD` reports tracked paths only, so this is a
    // property of the command chosen; pin the command.
    gitDiffReturns("", "");
    await runPrepPhase(OPTIONS);

    const diffArgs = argvOf(spawnMock.mock.calls, 0);
    // `--relative` so the paths suit `git restore` from a subdirectory
    expect(diffArgs).toEqual(["diff", "--name-only", "--relative", "-z", "HEAD"]);
  });
});

describe("runPrepPhase — the engine's git", () => {
  it("restores through gitExecAsync with literal pathspecs and no inherited environment", async () => {
    gitDiffReturns("", "src/generated.js\n");
    await runPrepPhase(OPTIONS);

    const [restore] = restoreCalls() as [[{ args: string[]; env?: Record<string, string> }]];
    expect(restore[0].env).toEqual({ GIT_LITERAL_PATHSPECS: "1" });
    // none of the run's secrets ride along: no env passed means gitExec's restricted base
    expect(JSON.stringify(spawnMock.mock.calls)).not.toContain("GITHUB_TOKEN");
  });

  it("takes the dirty snapshot through gitExecAsync too, with no echo of the file list", async () => {
    await runPrepPhase(OPTIONS);
    expect(spawnMock.mock.calls[0]?.[0]).toMatchObject({ log: false });
  });
});

describe("runPrepPhase — clean-up survives failure", () => {
  it("still restores when a step throws partway through, and reports it as an issue", async () => {
    // A step that dies after its install has already rewritten tracked files
    // must not leave the checkout dirty, and must not take the phase down.
    gitDiffReturns("", "src/generated.js\n");
    steps[0] = fakeStep("node", {
      run: async () => {
        throw new Error("npm ci exploded");
      },
    });

    const results = await runPrepPhase(OPTIONS);

    expect(results[0]?.dependenciesInstalled).toBe(false);
    expect(results[0]?.issues.join(" ")).toContain("npm ci exploded");
    expect(restoreCalls()).toHaveLength(1);
  });

  it("runs the remaining steps after one throws", async () => {
    const python = vi.fn(async () => nodeResult());
    steps[0] = fakeStep("node", {
      run: async () => {
        throw new Error("killed after 300s");
      },
    });
    steps[1] = fakeStep("python", { run: python });

    const results = await runPrepPhase(OPTIONS);

    expect(python).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(2);
  });

  it("neither snapshots nor restores when lifecycle scripts were suppressed", async () => {
    // Prep cannot have rewritten a tracked file then, so every dirty path is the
    // agent's (the install runs beside it) and a restore would discard its edits.
    gitDiffReturns("", "src/agent-edit.ts\n");

    await runPrepPhase({ ...OPTIONS, ignoreNodeScripts: true });

    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("warns but does not throw when the restore itself fails", async () => {
    gitDiffReturns("", "src/generated.js\n");
    spawnMock.mockImplementation(async (opts: { args: string[] }) => {
      if (opts.args[0] === "restore") {
        return { exitCode: 1, stdout: "", stderr: "pathspec did not match" };
      }
      return {
        exitCode: 0,
        stdout: spawnMock.mock.calls.length > 1 ? "src/generated.js\0" : "",
        stderr: "",
      };
    });

    await expect(runPrepPhase(OPTIONS)).resolves.toBeDefined();
    expect(logMock.warning.mock.calls.flat().join(" ")).toContain("failed to restore");
  });

  it("fails loudly when the pre-prep snapshot cannot be taken", async () => {
    // Without a trustworthy baseline the restore step cannot tell prep's dirt
    // from the user's, so proceeding would risk exactly the destructive case
    // above. Refusing is correct.
    spawnMock.mockResolvedValue({ exitCode: 128, stdout: "", stderr: "not a git repository" });

    await expect(runPrepPhase(OPTIONS)).rejects.toThrow(/git diff --name-only HEAD failed/);
    expect(steps[0]).toBeDefined();
  });
});

describe("runPrepPhase — a tree that became untrusted mid-install", () => {
  it("reports the step as not run, not as a failure, and still runs the next step", async () => {
    steps[0] = fakeStep("node", {
      run: async () => {
        throw new InstallNotRunError("the checked-out tree became untrusted (a fork)");
      },
    });
    const python = vi.fn(async () => nodeResult());
    steps[1] = fakeStep("python", { run: python });

    const results = await runPrepPhase(OPTIONS);

    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ language: "unknown", dependenciesInstalled: false });
    expect(results[0]?.issues[0]).toMatch(
      /^not run: dependencies were not installed because the checked-out tree became untrusted/,
    );
    expect(results[0]?.issues[0]).not.toMatch(/failed:/);
    expect(python).toHaveBeenCalled();
  });
});
