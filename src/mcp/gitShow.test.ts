import { beforeEach, describe, expect, it, vi } from "vitest";

type OnError = (r: { status: number; stdout: string; stderr: string; error?: string }) => void;
const shellMock = vi.hoisted(() => vi.fn());

vi.mock("@infraweaver-io/sandbox/shell", () => ({ $: shellMock }));

import { gitShowOrNull } from "#app/mcp/gitShow";

/** `$` for a failing git: reports through onError, then returns the trimmed stdout */
function failWith(stderr: string, status = 128) {
  shellMock.mockImplementation((_cmd: string, _args: string[], opts: { onError?: OnError }) => {
    opts.onError?.({ status, stdout: "", stderr });
    return "";
  });
}

describe("gitShowOrNull", () => {
  beforeEach(() => {
    shellMock.mockReset();
  });

  it("returns the file content at the ref", () => {
    shellMock.mockReturnValue('resource "a" "b" {}');
    expect(gitShowOrNull("HEAD", "main.tf")).toBe('resource "a" "b" {}');
    expect(shellMock.mock.calls[0]?.[1]).toEqual(["show", "HEAD:main.tf"]);
  });

  it("returns an empty file as an empty string, not null", () => {
    shellMock.mockReturnValue("");
    expect(gitShowOrNull("HEAD", "empty.tf")).toBe("");
  });

  it("returns null for a path that is not in that commit", () => {
    failWith("fatal: path 'new.tf' exists on disk, but not in 'abc123'");
    expect(gitShowOrNull("abc123", "new.tf")).toBeNull();
    failWith("fatal: path 'gone.tf' does not exist in 'HEAD'");
    expect(gitShowOrNull("HEAD", "gone.tf")).toBeNull();
  });

  it("throws on any other failure, so a gate fails closed", () => {
    failWith("fatal: bad object abc123");
    expect(() => gitShowOrNull("abc123", "main.tf")).toThrow(
      /git show abc123:main.tf failed \(exit 128\): fatal: bad object abc123/,
    );
  });
});
