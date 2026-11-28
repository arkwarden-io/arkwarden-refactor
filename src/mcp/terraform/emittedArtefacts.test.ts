import { describe, expect, it } from "vitest";
import { gitBlobId } from "#app/mcp/terraform/emittedArtefacts";

describe("gitBlobId", () => {
  it("is the id git gives the same bytes", () => {
    // `printf 'hello\n' | git hash-object --stdin`
    expect(gitBlobId("hello\n")).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
    // multi-byte content is counted in bytes, not characters: `printf 'é' | git hash-object --stdin`
    expect(gitBlobId("é")).toBe("4b04fff51468d8ab5201ab02b725dc477bc7cb45");
  });

  it("takes bytes as well as text, and does not decode them", () => {
    expect(gitBlobId(Buffer.from("hello\n"))).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
    // not UTF-8: a round trip through text would change these bytes
    const bytes = Buffer.from([0xff, 0xfe]);
    expect(gitBlobId(bytes)).not.toBe(gitBlobId(bytes.toString("utf8")));
  });
});
