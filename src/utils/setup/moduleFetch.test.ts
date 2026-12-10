import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildModuleFetchGitEnv,
  buildModuleFetchSshEnv,
  moduleFetchHosts,
  resolveModuleFetchEnv,
} from "#app/utils/setup/moduleFetch";

describe("buildModuleFetchGitEnv", () => {
  it("injects a Basic auth extraheader per host via GIT_CONFIG_*", () => {
    const env = buildModuleFetchGitEnv("tok123", ["github.com"]);
    expect(env.GIT_CONFIG_COUNT).toBe("1");
    expect(env.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraheader");
    const expected = `Authorization: Basic ${Buffer.from("x-access-token:tok123").toString("base64")}`;
    expect(env.GIT_CONFIG_VALUE_0).toBe(expected);
  });

  it("never embeds the raw token in a key/url (only in the auth header value)", () => {
    const env = buildModuleFetchGitEnv("supersecret", ["github.com"]);
    expect(env.GIT_CONFIG_KEY_0).not.toContain("supersecret");
    // the token is base64'd inside the header, not present verbatim.
    expect(env.GIT_CONFIG_VALUE_0).not.toContain("supersecret");
  });

  it("emits one entry per host and de-duplicates case-insensitively", () => {
    const env = buildModuleFetchGitEnv("t", ["github.com", "GitHub.com", "ghe.acme.dev"]);
    expect(env.GIT_CONFIG_COUNT).toBe("2");
    expect(env.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraheader");
    expect(env.GIT_CONFIG_KEY_1).toBe("http.https://ghe.acme.dev/.extraheader");
  });

  it("returns an empty object when no usable host remains", () => {
    expect(buildModuleFetchGitEnv("t", [])).toEqual({});
    expect(buildModuleFetchGitEnv("t", ["  "])).toEqual({});
  });
});

describe("moduleFetchHosts", () => {
  it("defaults to github.com", () => {
    expect(moduleFetchHosts(undefined)).toEqual(["github.com"]);
  });

  it("adds a GitHub Enterprise Server host from GITHUB_SERVER_URL", () => {
    expect(moduleFetchHosts("https://ghe.acme.dev")).toEqual(["github.com", "ghe.acme.dev"]);
  });

  it("does not duplicate github.com on a github.com-hosted run", () => {
    // GITHUB_SERVER_URL is https://github.com on github.com — the seeded host
    // must not repeat (and is matched case-insensitively).
    expect(moduleFetchHosts("https://github.com")).toEqual(["github.com"]);
    expect(moduleFetchHosts("https://GitHub.com")).toEqual(["github.com"]);
  });

  it("ignores a malformed server url", () => {
    expect(moduleFetchHosts("not a url")).toEqual(["github.com"]);
  });
});

describe("resolveModuleFetchEnv", () => {
  it("returns undefined without a token (the common public/registry case)", () => {
    expect(resolveModuleFetchEnv({})).toBeUndefined();
    expect(resolveModuleFetchEnv({ moduleFetchToken: "   " })).toBeUndefined();
  });

  it("builds the git env when a token is supplied", () => {
    const env = resolveModuleFetchEnv({ moduleFetchToken: "abc" });
    expect(env?.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraheader");
  });

  it("adds a scoped GIT_SSH_COMMAND when an SSH key + key dir are supplied", () => {
    const writes: Array<{ path: string; contents: string }> = [];
    const env = resolveModuleFetchEnv(
      { moduleFetchSshKey: "PRIVATE-KEY-BODY" },
      { sshKeyDir: "/tmp/run", writeKey: (path, contents) => writes.push({ path, contents }) },
    );
    expect(env?.GIT_SSH_COMMAND).toContain(
      'ssh -i "/tmp/run/.arkwarden-credentials/module_fetch_key"',
    );
    expect(env?.GIT_SSH_COMMAND).toContain("IdentitiesOnly=yes");
    expect(env?.GIT_SSH_COMMAND).toContain("StrictHostKeyChecking=accept-new");
    // the key is written (0600 in the real writer), with a trailing newline ssh needs.
    expect(writes).toHaveLength(1);
    expect(writes[0]?.contents).toBe("PRIVATE-KEY-BODY\n");
  });

  it("writes the key out of the run's tmpdir, which the agent shell can read", () => {
    const work = mkdtempSync(join(tmpdir(), "mf-key-"));
    try {
      const env = resolveModuleFetchEnv({ moduleFetchSshKey: "KEY" }, { sshKeyDir: work });
      const path = /ssh -i "([^"]+)"/.exec(env?.GIT_SSH_COMMAND ?? "")?.[1] ?? "";
      expect(path).not.toBe("");
      expect(path.startsWith(work)).toBe(false);
      expect(readFileSync(path, "utf8")).toBe("KEY\n");
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readdirSync(work)).toEqual([]);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("combines HTTPS token + SSH key in one env (independent transports)", () => {
    const env = resolveModuleFetchEnv(
      { moduleFetchToken: "tok", moduleFetchSshKey: "key" },
      { sshKeyDir: "/tmp/run", writeKey: () => {} },
    );
    expect(env?.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraheader");
    expect(env?.GIT_SSH_COMMAND).toBeDefined();
  });

  it("does NOT activate SSH without a key dir (no scratch space for the key)", () => {
    expect(resolveModuleFetchEnv({ moduleFetchSshKey: "key" })).toBeUndefined();
  });
});

describe("buildModuleFetchSshEnv", () => {
  it("returns {} for a blank key", () => {
    expect(buildModuleFetchSshEnv("  ", "/tmp/run", () => {})).toEqual({});
  });

  it("appends a trailing newline only when missing", () => {
    const writes: string[] = [];
    buildModuleFetchSshEnv("has-newline\n", "/tmp/run", (_p, c) => writes.push(c));
    expect(writes[0]).toBe("has-newline\n");
  });
});
