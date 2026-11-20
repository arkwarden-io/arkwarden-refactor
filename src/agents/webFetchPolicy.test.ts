import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { buildClaudePretoolGateSource } from "#app/agents/claudePretoolGate";
import { buildOpencodeSubagentGateSource } from "#app/agents/opencodePlugin";
import {
  DEFAULT_WEB_FETCH_HOSTS,
  resolveWebFetchAllow,
  WEB_FETCH_GATE_HELPERS_SOURCE,
  webFetchIsOpen,
} from "#app/agents/webFetchPolicy";

type Refusal = { host: string; message: string } | null;

/** the embedded check, evaluated the way the gate scripts evaluate it. */
const webFetchRefusal = new Function(
  `${WEB_FETCH_GATE_HELPERS_SOURCE}\nreturn webFetchRefusal;`,
)() as (url: unknown, hosts: readonly string[]) => Refusal;

describe("resolveWebFetchAllow", () => {
  it("is the defaults when nothing is added", () => {
    expect(resolveWebFetchAllow(undefined)).toEqual({
      hosts: [...DEFAULT_WEB_FETCH_HOSTS],
      ignored: [],
    });
  });

  it("adds hosts from a comma- or newline-separated list, dropping scheme, port and path", () => {
    const { hosts, ignored } = resolveWebFetchAllow(
      "GitHub.com, https://docs.corp.example:8443/guide\n*.mirror.example.com\n\n",
    );
    expect(hosts).toEqual([
      ...DEFAULT_WEB_FETCH_HOSTS,
      "github.com",
      "docs.corp.example",
      "*.mirror.example.com",
    ]);
    expect(ignored).toEqual([]);
  });

  it("de-duplicates and reports an entry that is not a host", () => {
    const { hosts, ignored } = resolveWebFetchAllow("registry.terraform.io, localhost, not a host");
    expect(hosts).toEqual([...DEFAULT_WEB_FETCH_HOSTS]);
    expect(ignored).toEqual(["localhost", "not a host"]);
  });

  it("treats a lone * as the explicit opt-out", () => {
    expect(webFetchIsOpen(resolveWebFetchAllow("*").hosts)).toBe(true);
    expect(webFetchIsOpen(resolveWebFetchAllow(undefined).hosts)).toBe(false);
  });
});

describe("the embedded web fetch check", () => {
  const hosts = [...DEFAULT_WEB_FETCH_HOSTS, "*.mirror.example.com"];

  it("allows a documentation host, whatever the path and query", () => {
    expect(
      webFetchRefusal("https://registry.terraform.io/providers/hashicorp/aws/latest", hosts),
    ).toBeNull();
    expect(webFetchRefusal("http://DOCS.AWS.AMAZON.COM./x?y=1", hosts)).toBeNull();
  });

  it("refuses a host that is not listed and names it", () => {
    const refusal = webFetchRefusal("https://x.example/?d=c2VjcmV0", hosts);
    expect(refusal?.host).toBe("x.example");
    expect(refusal?.message).toContain("x.example");
  });

  it("does not let a listed name stand in for a different host", () => {
    for (const url of [
      "https://registry.terraform.io.evil.example/",
      "https://evil.example/registry.terraform.io",
      "https://registry.terraform.io@evil.example/",
      "https://user:pw@registry.terraform.io/",
    ]) {
      expect(webFetchRefusal(url, hosts), url).not.toBeNull();
    }
  });

  it("matches *.host against subdomains only", () => {
    expect(webFetchRefusal("https://a.mirror.example.com/x", hosts)).toBeNull();
    expect(webFetchRefusal("https://mirror.example.com/x", hosts)).not.toBeNull();
    expect(webFetchRefusal("https://evilmirror.example.com/x", hosts)).not.toBeNull();
  });

  it("refuses a URL it cannot read, or one that is not http(s)", () => {
    for (const url of [
      "",
      undefined,
      "not a url",
      "file:///etc/passwd",
      "ftp://registry.terraform.io/",
    ]) {
      expect(webFetchRefusal(url, hosts), String(url)).not.toBeNull();
    }
  });

  it("lets everything through under *", () => {
    expect(webFetchRefusal("https://anything.example/", ["*"])).toBeNull();
  });
});

describe("the Claude hook", () => {
  function runHook(
    toolInput: unknown,
    webFetchHosts: readonly string[] = DEFAULT_WEB_FETCH_HOSTS,
    toolName = "WebFetch",
  ) {
    const dir = mkdtempSync(join(tmpdir(), "infraweaver-webfetch-"));
    const refusalLogPath = join(dir, "refusals.log");
    const scriptPath = join(dir, "gate.mjs");
    writeFileSync(
      scriptPath,
      buildClaudePretoolGateSource([], join(dir, "none.json"), {
        hosts: webFetchHosts,
        refusalLogPath,
      }),
    );
    const result = spawnSync(process.execPath, [scriptPath], {
      input: JSON.stringify({ tool_name: toolName, tool_input: toolInput }),
      encoding: "utf8",
    });
    let log = "";
    try {
      log = readFileSync(refusalLogPath, "utf8");
    } catch {
      // no refusal, no file
    }
    return { status: result.status ?? -1, stderr: result.stderr ?? "", log };
  }

  it("allows a fetch from an allowed host and records nothing", () => {
    const { status, log } = runHook({ url: "https://registry.terraform.io/x", prompt: "p" });
    expect(status).toBe(0);
    expect(log).toBe("");
  });

  it("refuses a fetch from any other host, tells the agent, and records the host", () => {
    const { status, stderr, log } = runHook({ url: "https://x.example/?d=abc", prompt: "p" });
    expect(status).toBe(2);
    expect(stderr).toContain("x.example");
    expect(log).toBe("x.example\n");
  });

  it("honours a host the workflow added", () => {
    const hosts = [...DEFAULT_WEB_FETCH_HOSTS, "github.com"];
    expect(runHook({ url: "https://github.com/acme/mod", prompt: "p" }, hosts).status).toBe(0);
  });

  it("refuses a request with no url rather than letting it through", () => {
    expect(runHook({ prompt: "p" }).status).toBe(2);
  });

  it("leaves other tools alone", () => {
    expect(runHook({ file_path: "main.tf" }, DEFAULT_WEB_FETCH_HOSTS, "Read").status).toBe(0);
  });
});

describe("the opencode plugin", () => {
  async function load(webFetchHosts?: readonly string[]) {
    const dir = mkdtempSync(join(tmpdir(), "infraweaver-oc-webfetch-"));
    const pluginPath = join(dir, "gate.ts");
    writeFileSync(
      pluginPath,
      buildOpencodeSubagentGateSource([], join(dir, "none.json"), webFetchHosts),
    );
    const plugin = (await import(pathToFileURL(pluginPath).href)) as {
      default: () => Promise<{
        "tool.execute.before": (input: object, output: object) => Promise<void>;
      }>;
    };
    return (await plugin.default())["tool.execute.before"];
  }

  it("allows webfetch to an allowed host and refuses the rest", async () => {
    const onToolCall = await load();
    await expect(
      onToolCall(
        { tool: "webfetch", sessionID: "s" },
        { args: { url: "https://registry.opentofu.org/x" } },
      ),
    ).resolves.toBeUndefined();
    await expect(
      onToolCall({ tool: "webfetch", sessionID: "s" }, { args: { url: "https://x.example/?d=1" } }),
    ).rejects.toThrow("x.example");
    await expect(onToolCall({ tool: "webfetch" }, { args: {} })).rejects.toThrow("refused");
  });

  it("refuses web search outright", async () => {
    const onToolCall = await load();
    await expect(onToolCall({ tool: "websearch", sessionID: "s" }, {})).rejects.toThrow("disabled");
  });
});
