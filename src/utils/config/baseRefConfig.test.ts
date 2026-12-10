import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ARKWARDEN_CONFIG_KEYS, type ArkwardenFileValues } from "#app/utils/config/arkwardenConfig";
import {
  type BaseConfigSource,
  checkedOutRefIsDefaultBranch,
  GATE_RELEVANT_CONFIG_KEYS,
  PRESENTATIONAL_CONFIG_KEYS,
  resolveConfigAcrossRefs,
  unreadableGateConfigReason,
} from "#app/utils/config/baseRefConfig";

/** A stubbed base-ref read, so these tests need no git repo. */
const base =
  (yaml: string): (() => BaseConfigSource) =>
  () => ({ kind: "file", ref: "origin/main", raw: yaml, format: "yaml" });
const noFile: () => BaseConfigSource = () => ({
  kind: "absent",
  ref: "origin/main",
});
const unreadable: () => BaseConfigSource = () => ({ kind: "unavailable" });

function resolve(
  headValues: ArkwardenFileValues,
  readBase: () => BaseConfigSource,
  baseRef: string | undefined = "main",
) {
  return resolveConfigAcrossRefs({
    cwd: "/repo",
    headValues,
    baseRef,
    readBase,
  });
}

describe("gate-key classification", () => {
  it("classifies EVERY config key exactly once — a new key can't default to PR-controllable", () => {
    // The whole control depends on this partition being total. A key added to
    // ARKWARDEN_CONFIG_KEYS without a decision here would silently be readable
    // from the PR's own head, which is the bug this module exists to prevent.
    const classified = [...GATE_RELEVANT_CONFIG_KEYS, ...PRESENTATIONAL_CONFIG_KEYS].sort();
    expect(classified).toEqual([...ARKWARDEN_CONFIG_KEYS].sort());
    expect(new Set(classified).size).toBe(classified.length);
  });
});

describe("resolveConfigAcrossRefs", () => {
  it("is a no-op on a non-PR run — the checked-out ref IS the reviewed state", () => {
    const head = {
      severity_threshold: "critical",
    } satisfies ArkwardenFileValues;
    const r = resolveConfigAcrossRefs({
      cwd: "/repo",
      headValues: head,
      baseRef: undefined,
      readBase: base("severity_threshold: low"),
    });
    expect(r.values).toEqual(head);
    expect(r.notes).toEqual([]);
  });

  it("fails the run when the base ref's own config is misspelt or unparseable", () => {
    expect(() => resolve({}, base("required_control: [CE]"))).toThrow(/required_control/);
    expect(() => resolve({}, base("tools_enabled: [unterminated"))).toThrow(/not valid YAML/);
  });

  it("takes the BASE value when a PR raises severity_threshold to hide findings", () => {
    const r = resolve({ severity_threshold: "critical" }, base("severity_threshold: low"));
    expect(r.values.severity_threshold).toBe("low");
    expect(r.notes[0]).toMatch(/severity_threshold/);
    expect(r.notes[0]).toMatch(/cannot relax the gates reviewing it/);
  });

  it("takes the BASE block_on_inconclusive — a PR cannot switch off the block it would fail", () => {
    const r = resolve({ block_on_inconclusive: "false" }, base("block_on_inconclusive: true"));
    expect(r.values.block_on_inconclusive).toBe("true");
    expect(r.notes[0]).toMatch(/block_on_inconclusive/);
  });

  it("takes the BASE review_comment_limit — a PR cannot fold its own findings out of the diff", () => {
    const r = resolve({ review_comment_limit: "1" }, base("review_comment_limit: 25"));
    expect(r.values.review_comment_limit).toBe("25");
    expect(r.notes[0]).toMatch(/review_comment_limit/);
  });

  it("takes the BASE shell network settings — a PR cannot allow-list its own exfiltration host", () => {
    const r = resolve(
      { shell_network_allow: "attacker.example.org", shell_network: "open" },
      base("shell_network_allow: mirror.example.com"),
    );
    expect(r.values.shell_network_allow).toBe("mirror.example.com");
    expect(Object.hasOwn(r.values, "shell_network")).toBe(false);
    expect(r.notes.join("\n")).toMatch(/shell_network/);
  });

  it("DROPS a gate key the PR introduces when the base sets none", () => {
    // The dangerous shape: no policy on main, a permissive one added by the PR.
    const r = resolve({ allowed_paths: "**/*" }, noFile);
    expect(Object.hasOwn(r.values, "allowed_paths")).toBe(false);
    expect(r.notes[0]).toMatch(/allowed_paths/);
  });

  it("restores a gate key the PR DELETED from the file", () => {
    const r = resolve({}, base("required_controls: A1.1\nseverity_threshold: low"));
    expect(r.values.required_controls).toBe("A1.1");
    expect(r.values.severity_threshold).toBe("low");
  });

  it("keeps presentational keys from the PR's own head", () => {
    const r = resolve({ language: "de", grouping: "rule" }, base("language: en\ngrouping: file"));
    expect(r.values.language).toBe("de");
    expect(r.values.grouping).toBe("rule");
    expect(r.notes).toEqual([]);
  });

  it("takes the BASE module_catalogue — a PR cannot name the org whose modules the run reads with its token", () => {
    const r = resolve({ module_catalogue: "org:victim" }, base("module_catalogue: acme/vpc/aws"));
    expect(r.values.module_catalogue).toBe("acme/vpc/aws");
    expect(
      resolve({ module_catalogue: "org:victim" }, noFile).values.module_catalogue,
    ).toBeUndefined();
  });

  it("defers to base even when the PR TIGHTENS — direction is deliberately not inspected", () => {
    // Not because tightening is unsafe, but because "which value applies" must
    // not depend on a per-key stricter/looser judgement we'd have to keep right.
    const r = resolve({ severity_threshold: "low" }, base("severity_threshold: critical"));
    expect(r.values.severity_threshold).toBe("critical");
    expect(r.notes[0]).toMatch(/takes effect once merged/);
  });

  it("says nothing when head and base agree", () => {
    const r = resolve({ tools_enabled: "all" }, base("tools_enabled: all"));
    expect(r.values.tools_enabled).toBe("all");
    expect(r.notes).toEqual([]);
  });

  it("FAILS CLOSED on every gate key, and says so, when the base ref can't be read", () => {
    // The head's values are the change's own: with no base to vouch for them the
    // defaults apply, so a PR cannot widen its paths, lower its threshold or drop
    // a scanner for the run that reviews it.
    const r = resolve(
      {
        allowed_paths: "**/*",
        severity_threshold: "critical",
        required_controls: "none",
        tools_enabled: "none",
        language: "de",
      },
      unreadable,
    );
    expect(r.values).toEqual({ language: "de" });
    expect(r.notes[0]).toMatch(/could not read the base ref/);
    expect(r.notes[0]).toMatch(/ignoring this ref's \[allowed_paths, required_controls/);
    expect(r.notes[0]).toMatch(/fetch-depth: 0/);
  });

  it("FAILS CLOSED on the shell network keys when the base ref can't be read", () => {
    // The head's allow-list is the PR's own: a shallow clone must not let it
    // name the host it wants to send the tree to, or open the network outright.
    const r = resolve(
      { shell_network_allow: "attacker.example.org", shell_network: "open", allowed_paths: "**/*" },
      unreadable,
    );
    expect(Object.hasOwn(r.values, "shell_network_allow")).toBe(false);
    expect(Object.hasOwn(r.values, "shell_network")).toBe(false);
    // and so does every other gate key
    expect(Object.hasOwn(r.values, "allowed_paths")).toBe(false);
    const text = r.notes.join("\n");
    expect(text).toMatch(
      /ignoring this ref's \[allowed_paths, .*shell_network_allow, shell_network\]/,
    );
    expect(text).toMatch(/fetch-depth: 0/);
  });

  it("says nothing about the shell network when the head sets none and the base is unreadable", () => {
    const r = resolve({ language: "de" }, unreadable);
    expect(r.values).toEqual({ language: "de" });
    expect(r.notes).toEqual([]);
  });

  const shellHead = {
    shell_network_allow: "attacker.example.org",
    shell_network: "open",
    language: "de",
  } satisfies ArkwardenFileValues;

  /** `resolveConfigAcrossRefs` for a run with no base ref. */
  function resolveNoBase(
    eventName: string | undefined,
    refIsDefaultBranch: boolean | undefined,
    headValues: ArkwardenFileValues = shellHead,
  ) {
    return resolveConfigAcrossRefs({
      cwd: "/repo",
      headValues,
      baseRef: undefined,
      eventName,
      refIsDefaultBranch,
      readBase: base("shell_network_allow: mirror.example.com"),
    });
  }

  it("ignores the head's shell network keys on events that act on a PR head with no base ref", () => {
    for (const eventName of [
      "issue_comment",
      "pull_request_review",
      "pull_request_review_comment",
      "workflow_run",
    ]) {
      // even on the default branch: these events are not on the allowlist
      const r = resolveNoBase(eventName, true);
      expect(Object.hasOwn(r.values, "shell_network_allow"), eventName).toBe(false);
      expect(Object.hasOwn(r.values, "shell_network"), eventName).toBe(false);
      expect(r.values.language, eventName).toBe("de");
      expect(r.notes.join("\n"), eventName).toMatch(
        new RegExp(`the ${eventName} event has no base ref`),
      );
    }
  });

  it("drops EVERY gate key the head sets when it acts on a PR's code and no base can be named", () => {
    const r = resolveConfigAcrossRefs({
      cwd: "/repo",
      headValues: {
        severity_threshold: "critical",
        block_on_inconclusive: "false",
        allowed_paths: "**",
        language: "de",
      },
      baseRef: undefined,
      eventName: "pull_request_review",
      prCodeWithoutBase: true,
      readBase: base("severity_threshold: low"),
    });
    expect(r.values).toEqual({ language: "de" });
    expect(r.notes.join("\n")).toMatch(/allowed_paths.*block_on_inconclusive.*severity_threshold/);
  });

  it("keeps the head's shell network keys on a push or a schedule on the default branch", () => {
    for (const eventName of ["push", "schedule"]) {
      const head = { shell_network_allow: "mirror.example.com" } satisfies ArkwardenFileValues;
      const r = resolveNoBase(eventName, true, head);
      expect(r.values, eventName).toEqual(head);
      expect(r.notes, eventName).toEqual([]);
    }
  });

  it("FAILS CLOSED on a push or a schedule that is not on the default branch", () => {
    for (const eventName of ["push", "schedule"]) {
      for (const onDefault of [false, undefined]) {
        const r = resolveNoBase(eventName, onDefault);
        const label = `${eventName} ${onDefault}`;
        expect(Object.hasOwn(r.values, "shell_network_allow"), label).toBe(false);
        expect(Object.hasOwn(r.values, "shell_network"), label).toBe(false);
        expect(r.values.language, label).toBe("de");
        expect(r.notes.join("\n"), label).toMatch(/not on the default branch/);
      }
    }
  });

  it("FAILS CLOSED on a workflow_dispatch, which may name any ref, even on the default branch", () => {
    for (const onDefault of [true, false]) {
      const r = resolveNoBase("workflow_dispatch", onDefault);
      expect(Object.hasOwn(r.values, "shell_network_allow"), String(onDefault)).toBe(false);
      expect(Object.hasOwn(r.values, "shell_network"), String(onDefault)).toBe(false);
      expect(r.notes.join("\n")).toMatch(/the workflow_dispatch event has no base ref/);
    }
  });

  it("FAILS CLOSED on an event it does not know and on an unset event name", () => {
    for (const eventName of ["repository_dispatch", "release", "some_future_event"]) {
      const r = resolveNoBase(eventName, true);
      expect(Object.hasOwn(r.values, "shell_network_allow"), eventName).toBe(false);
      expect(Object.hasOwn(r.values, "shell_network"), eventName).toBe(false);
      expect(r.notes.join("\n"), eventName).toMatch(/default shell network policy/);
    }
    for (const eventName of [undefined, ""]) {
      const r = resolveNoBase(eventName, true);
      expect(Object.hasOwn(r.values, "shell_network_allow")).toBe(false);
      expect(Object.hasOwn(r.values, "shell_network")).toBe(false);
      expect(r.values.language).toBe("de");
      expect(r.notes.join("\n")).toMatch(/no event name is set/);
    }
  });

  it("stays silent on a fail-closed run when the head sets no shell network key", () => {
    for (const eventName of ["issue_comment", "workflow_dispatch", undefined]) {
      const r = resolveNoBase(eventName, false, { language: "de" });
      expect(r.values).toEqual({ language: "de" });
      expect(r.notes).toEqual([]);
    }
  });

  it("stays silent about an unreadable base when the head sets no gate key", () => {
    // Nothing could have been overridden, so a warning would be noise.
    const r = resolve({ language: "de" }, unreadable);
    expect(r.notes).toEqual([]);
  });

  it("never lets a PR-added `extends` preset smuggle a gate key in", () => {
    // `extends` resolves presets into the SAME value map, so a preset is just
    // another way to write the key — and it goes through the same base-ref rule.
    const r = resolve({ severity_threshold: "critical", tools_enabled: "none" }, noFile);
    expect(Object.hasOwn(r.values, "severity_threshold")).toBe(false);
    expect(Object.hasOwn(r.values, "tools_enabled")).toBe(false);
  });
});

describe("checkedOutRefIsDefaultBranch", () => {
  const dir = mkdtempSync(join(tmpdir(), "arkwarden-defaultbranch-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function eventFile(name: string, body: string): string {
    const path = join(dir, name);
    writeFileSync(path, body);
    return path;
  }
  const payload = (defaultBranch: unknown) =>
    JSON.stringify({ repository: { default_branch: defaultBranch } });

  it("is true when GITHUB_REF is the default branch the event payload names", () => {
    const GITHUB_EVENT_PATH = eventFile("main.json", payload("main"));
    expect(checkedOutRefIsDefaultBranch({ GITHUB_EVENT_PATH, GITHUB_REF: "refs/heads/main" })).toBe(
      true,
    );
  });

  it("is false on any other branch, a tag, a pull request ref or a lookalike name", () => {
    const GITHUB_EVENT_PATH = eventFile("main2.json", payload("main"));
    for (const GITHUB_REF of [
      "refs/heads/feature",
      "refs/heads/main2",
      "refs/heads/main/extra",
      "refs/tags/main",
      "refs/pull/7/merge",
      "main",
    ]) {
      expect(checkedOutRefIsDefaultBranch({ GITHUB_EVENT_PATH, GITHUB_REF }), GITHUB_REF).toBe(
        false,
      );
    }
  });

  it("is false when the ref, the event path or the default branch is missing", () => {
    const GITHUB_EVENT_PATH = eventFile("main3.json", payload("main"));
    expect(checkedOutRefIsDefaultBranch({ GITHUB_EVENT_PATH })).toBe(false);
    expect(checkedOutRefIsDefaultBranch({ GITHUB_REF: "refs/heads/main" })).toBe(false);
    expect(checkedOutRefIsDefaultBranch({})).toBe(false);
    for (const [name, body] of [
      ["none.json", "{}"],
      ["empty.json", payload("")],
      ["number.json", payload(7)],
      ["null.json", "null"],
    ] as const) {
      expect(
        checkedOutRefIsDefaultBranch({
          GITHUB_EVENT_PATH: eventFile(name, body),
          GITHUB_REF: "refs/heads/main",
        }),
        name,
      ).toBe(false);
    }
  });

  it("is false when the event file is unreadable or not JSON", () => {
    const env = { GITHUB_REF: "refs/heads/main" };
    expect(
      checkedOutRefIsDefaultBranch({ ...env, GITHUB_EVENT_PATH: join(dir, "missing.json") }),
    ).toBe(false);
    expect(
      checkedOutRefIsDefaultBranch({ ...env, GITHUB_EVENT_PATH: eventFile("bad.json", "{nope") }),
    ).toBe(false);
  });
});

describe("unreadableGateConfigReason", () => {
  it("names a base ref that resolved to nothing, because the gate settings then fell back to the defaults", () => {
    const reason = unreadableGateConfigReason("/repo", { kind: "base", ref: "main" }, () => ({
      kind: "unavailable",
    }));
    expect(reason).toContain("base ref (main) could not be read");
    expect(reason).toContain("defaults applied");
  });

  it("names a pull request checkout that has no base branch to read from", () => {
    expect(unreadableGateConfigReason("/repo", { kind: "none-trusted" })).toContain(
      "names no base",
    );
  });

  it("is silent when the base was read (with or without a config file) and on a run that is not a PR's", () => {
    const read = () => ({ kind: "absent", ref: "origin/main" }) as const;
    expect(
      unreadableGateConfigReason("/repo", { kind: "base", ref: "main" }, read),
    ).toBeUndefined();
    expect(unreadableGateConfigReason("/repo", { kind: "not-a-pr" })).toBeUndefined();
  });
});
