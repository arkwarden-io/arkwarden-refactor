import { describe, expect, it } from "vitest";
import { renderShellNetworkSummary } from "#app/mcp/networkSummary";

describe("renderShellNetworkSummary", () => {
  it("is nothing when nothing was refused and there is no note", () => {
    expect(renderShellNetworkSummary([], undefined)).toBeUndefined();
  });

  it("names each refused host with its count and says how to allow it", () => {
    const text = renderShellNetworkSummary(
      [
        { host: "pkgs.corp.example.com", reason: "not-allowed", count: 7 },
        { host: "169.254.169.254", reason: "ip-literal", count: 1 },
      ],
      undefined,
    );
    expect(text).toContain("### Shell network");
    expect(text).toContain("| `pkgs.corp.example.com` | 7 | not on the allow-list |");
    expect(text).toContain("| `169.254.169.254` | 1 | an IP address |");
    expect(text).toContain("`shell_network_allow`");
    expect(text).toContain("base branch");
  });

  it("points a refused github.com or pypi.org at the workflow input, not at the config file", () => {
    const text = renderShellNetworkSummary(
      [{ host: "github.com", reason: "not-allowed", count: 2 }],
      undefined,
    );
    expect(text).toContain("`shell_network_restore`");
    expect(text).toContain("workflow");
  });

  it("says nothing of shell_network_restore when no withheld host was refused", () => {
    const text = renderShellNetworkSummary(
      [{ host: "pkgs.corp.example.com", reason: "not-allowed", count: 1 }],
      undefined,
    );
    expect(text).not.toContain("shell_network_restore");
  });

  it("states why the shell was refused when the runner had no network namespace", () => {
    const text = renderShellNetworkSummary([], "the sandboxed shell was not started");
    expect(text).toContain("### Shell network");
    expect(text).toContain("the sandboxed shell was not started");
    expect(text).not.toContain("| Host |");
  });

  it("caps the table", () => {
    const refused = Array.from({ length: 40 }, (_, i) => ({
      host: `h${i}.example.com`,
      reason: "not-allowed" as const,
      count: 1,
    }));
    const text = renderShellNetworkSummary(refused, undefined) ?? "";
    expect(text).toContain("h24.example.com");
    expect(text).not.toContain("h25.example.com");
    expect(text).toContain("15 more");
  });
});
