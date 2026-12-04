import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as diagramRendererModule from "#app/mcp/terraform/diagramRenderer";
import {
  cutGraph,
  DIAGRAM_GRAPH_PATH,
  DIAGRAM_MAX_CHARS,
  type DiagramDeps,
  diagramSection,
  findingsDocument,
  parseGraph,
  pickNodes,
  prepareDiagramRenderer,
  RENDERER_TIMEOUT_MS,
  readGraphFile,
  refuseDiagram,
  renderReviewDiagram,
  resetDiagramWarning,
  runRenderer,
} from "#app/mcp/terraform/reviewDiagram";
import type { DeltaFinding } from "#app/mcp/terraform/scanDelta";
import type { RunResult } from "#app/mcp/terraform/subprocess";
import type { Concern } from "#app/mcp/terraform/types";
import { log } from "#app/utils/cli";

const treeTools = vi.hoisted(() => ({ runTreeToolSandboxed: vi.fn() }));
vi.mock("#app/mcp/terraform/treeTools", () => treeTools);

const node = (over: Record<string, unknown>) => ({ kind: "resource", account: "1", ...over });

/** a module call (0) with a bucket in it (1), a key (2), a role (3) and an instance (4) */
function graphDoc(over: Record<string, unknown> = {}) {
  return {
    schema: "arkwarden-import/graph/v1",
    run_id: "11111111-1111-1111-1111-111111111111",
    generated_at: "2026-11-20T10:00:00Z",
    tool: { name: "arkwarden-import", version: "0.1.0" },
    cloud: "aws",
    nodes: [
      node({
        kind: "module",
        source: "terraform-aws-modules/s3-bucket/aws",
        module_address: "module.logs",
      }),
      node({
        type: "aws_s3_bucket",
        id: "logs-bucket",
        address: "module.logs.aws_s3_bucket.this",
        parent: 0,
      }),
      node({ type: "aws_kms_key", id: "key-1", address: "aws_kms_key.main" }),
      node({ type: "aws_iam_role", id: "role-a", address: "aws_iam_role.app" }),
      node({ type: "aws_instance", id: "i-1", address: 'aws_instance.web["a"]' }),
    ],
    edges: [
      { from: 1, to: 2 },
      { from: 4, to: 3 },
      { from: 4, to: 2 },
    ],
    redaction: { ids_hashed: false, hash_alg: "hmac-sha256", addresses: "plain" },
    ...over,
  };
}

const parsed = (over: Record<string, unknown> = {}) => {
  const g = parseGraph(JSON.stringify(graphDoc(over)));
  if (!g) throw new Error("fixture graph did not parse");
  return g;
};

const finding = (
  address: string | null,
  severity: string,
  rule = "trivy:AVD-1",
  file = "main.tf",
): DeltaFinding =>
  ({
    address,
    concern: { severity, rule_id: rule, location: { file, line: 1 } } as Concern,
  }) as DeltaFinding;

describe("parseGraph", () => {
  it("accepts an Arkwarden Import graph", () => {
    expect(parsed().nodes).toHaveLength(5);
  });

  it.each([
    ["not JSON", "{"],
    ["not an object", "[]"],
    ["another schema", JSON.stringify(graphDoc({ schema: "arkwarden-import/graph/v2" }))],
    ["nodes that are not a list", JSON.stringify(graphDoc({ nodes: {} }))],
    ["a node of an unknown kind", JSON.stringify(graphDoc({ nodes: [node({ kind: "data" })] }))],
    ["a node with no account", JSON.stringify(graphDoc({ nodes: [{ kind: "resource" }] }))],
    ["an edge to no node", JSON.stringify(graphDoc({ edges: [{ from: 0, to: 9 }] }))],
    ["a parent that is no node", JSON.stringify(graphDoc({ nodes: [node({ parent: 3 })] }))],
  ])("refuses %s", (_name, text) => {
    expect(parseGraph(text)).toBeNull();
  });
});

describe("pickNodes", () => {
  it("takes the node at an address and the nodes one reference away, in both directions", () => {
    // the role is referred to by the instance; the key by the bucket and the instance
    expect([...pickNodes(parsed(), ["aws_iam_role.app"])].sort()).toEqual([3, 4]);
    expect([...pickNodes(parsed(), ["aws_kms_key.main"])].sort()).toEqual([1, 0, 2, 4].sort());
  });

  it("matches an address without the key of a for_each or count instance", () => {
    expect(pickNodes(parsed(), ["aws_instance.web"]).has(4)).toBe(true);
    expect(pickNodes(parsed(), ['aws_instance.web["b"]']).has(4)).toBe(true);
  });

  it("takes a module call's resources with it, and a resource's module call with it", () => {
    expect([...pickNodes(parsed(), ["module.logs"])].sort()).toEqual([0, 1, 2]);
    expect(pickNodes(parsed(), ["module.logs.aws_s3_bucket.this"]).has(0)).toBe(true);
  });

  it("picks nothing for an address the graph does not have", () => {
    expect(pickNodes(parsed(), ["aws_s3_bucket.other", "data.aws_caller_identity.me"]).size).toBe(
      0,
    );
  });
});

describe("cutGraph", () => {
  it("renumbers the nodes, their parents and the edges between them", () => {
    const { graph, old } = cutGraph(parsed(), new Set([0, 1, 2]));
    expect(old).toEqual([0, 1, 2]);
    expect(graph.edges).toEqual([{ from: 1, to: 2 }]);
    const { graph: cut, old: kept } = cutGraph(parsed(), new Set([1, 2, 0, 4]));
    expect(kept).toEqual([0, 1, 2, 4]);
    expect(cut.nodes[1]?.parent).toBe(0);
    expect(cut.edges).toEqual([
      { from: 1, to: 2 },
      { from: 3, to: 2 },
    ]);
  });

  it("drops a parent that is not kept rather than pointing it at the wrong node", () => {
    const { graph } = cutGraph(parsed(), new Set([1, 2]));
    expect(graph.nodes[0]).not.toHaveProperty("parent");
  });
});

describe("findingsDocument", () => {
  const findings = [
    { address: "aws_instance.web", severity: "critical", rule_id: "a" },
    { address: 'aws_instance.web["a"]', severity: "low", rule_id: "b" },
    { address: "aws_instance.web", severity: "critical", rule_id: "a" },
    { address: "module.logs", severity: "high", rule_id: "c" },
    { address: "aws_s3_bucket.gone", severity: "high", rule_id: "d" },
  ];

  it("places each finding on the resource at its address, by type and id", () => {
    expect(findingsDocument(parsed(), findings).findings).toEqual([
      { severity: "critical", rule_id: "a", type: "aws_instance", id: "i-1" },
      { severity: "low", rule_id: "b", type: "aws_instance", id: "i-1" },
    ]);
  });

  it("leaves out a finding on a module call and one whose address is not in the graph", () => {
    const doc = findingsDocument(parsed(), findings.slice(3));
    expect(doc.findings).toEqual([]);
  });
});

/** the same address in the dev and prod roots, a bucket only dev has, and a bucket with no environment at all */
function twoEnvironments() {
  return parsed({
    nodes: [
      node({ type: "aws_vpc", id: "vpc-dev", address: "aws_vpc.main", environment: "dev" }),
      node({ type: "aws_vpc", id: "vpc-prod", address: "aws_vpc.main", environment: "prod" }),
      node({ type: "aws_subnet", id: "sub-dev", address: "aws_subnet.a", environment: "dev" }),
      node({ type: "aws_subnet", id: "sub-prod", address: "aws_subnet.a", environment: "prod" }),
      node({
        type: "aws_s3_bucket",
        id: "only-dev",
        address: "aws_s3_bucket.logs",
        environment: "dev",
      }),
      node({ type: "aws_s3_bucket", id: "plain", address: "aws_s3_bucket.plain" }),
    ],
    edges: [
      { from: 2, to: 0 },
      { from: 3, to: 1 },
    ],
  });
}

describe("the same address in two environments", () => {
  const vpc = (file?: string) => ({
    address: "aws_vpc.main",
    severity: "high",
    rule_id: "r",
    ...(file === undefined ? {} : { file }),
  });

  it("puts a finding on the node of its own environment, taken from the path of its file", () => {
    expect(findingsDocument(twoEnvironments(), [vpc("envs/prod/main.tf")]).findings).toEqual([
      { severity: "high", rule_id: "r", type: "aws_vpc", id: "vpc-prod" },
    ]);
    expect(findingsDocument(twoEnvironments(), [vpc("envs/dev/aws/main.tf")]).findings).toEqual([
      { severity: "high", rule_id: "r", type: "aws_vpc", id: "vpc-dev" },
    ]);
  });

  it("matches the environment in any case and on a whole path segment only", () => {
    expect(findingsDocument(twoEnvironments(), [vpc("envs/PROD/main.tf")]).findings).toHaveLength(
      1,
    );
    // `production` and `devops` are not `prod` and `dev`
    expect(findingsDocument(twoEnvironments(), [vpc("envs/production/main.tf")]).findings).toEqual(
      [],
    );
    expect(findingsDocument(twoEnvironments(), [vpc("devops/main.tf")]).findings).toEqual([]);
  });

  it("marks neither node when the file does not say which environment, or says two", () => {
    expect(findingsDocument(twoEnvironments(), [vpc("main.tf")]).findings).toEqual([]);
    expect(findingsDocument(twoEnvironments(), [vpc()]).findings).toEqual([]);
    expect(findingsDocument(twoEnvironments(), [vpc("envs/dev/prod/main.tf")]).findings).toEqual(
      [],
    );
  });

  it("still marks an address only one environment has, and a node with no environment, whatever the file", () => {
    const found = findingsDocument(twoEnvironments(), [
      { address: "aws_s3_bucket.logs", severity: "low", rule_id: "a", file: "main.tf" },
      { address: "aws_s3_bucket.plain", severity: "low", rule_id: "b" },
    ]).findings;
    expect(found.map((f) => f.id)).toEqual(["only-dev", "plain"]);
  });

  it("draws the neighbourhood of the environment that changed, not of both", () => {
    const picked = pickNodes(twoEnvironments(), [
      { address: "aws_vpc.main", file: "envs/prod/main.tf" },
    ]);
    expect([...picked].sort()).toEqual([1, 3]);
    // a bare address, which says nothing of the root, pulls in neither
    expect(pickNodes(twoEnvironments(), ["aws_vpc.main"]).size).toBe(0);
  });

  it("keeps a graph that has no environments as it was: every node at the address", () => {
    const graph = parsed({
      nodes: [
        node({ type: "aws_vpc", id: "a", address: "aws_vpc.main" }),
        node({ type: "aws_vpc", id: "b", address: "aws_vpc.main" }),
      ],
      edges: [],
    });
    expect(
      findingsDocument(graph, [{ address: "aws_vpc.main", severity: "low", rule_id: "r" }])
        .findings,
    ).toHaveLength(2);
  });

  it("draws one environment's finding on its node when the review runs", async () => {
    const out = await renderReviewDiagram(
      {
        cwd: "/repo",
        baseSha: "b".repeat(40),
        headSha: "h".repeat(40),
        introduced: [finding("aws_vpc.main", "critical", "trivy:AVD-9", "envs/prod/main.tf")],
        bodyLength: 0,
      },
      {
        readGraph: () => JSON.stringify(twoEnvironments()),
        changed: async () => [],
        render: async (args) => {
          const findings = JSON.parse(readFileSync(args[3] as string, "utf8"));
          const graph = JSON.parse(readFileSync(args[1] as string, "utf8"));
          expect(findings.findings).toEqual([
            { severity: "critical", rule_id: "trivy:AVD-9", type: "aws_vpc", id: "vpc-prod" },
          ]);
          expect(graph.nodes.map((n: { id: string }) => n.id)).toEqual(["vpc-prod", "sub-prod"]);
          return { status: 0, stdout: "flowchart TB\n  n0\n", stderr: "", missing: false };
        },
      },
    );
    expect(out).toContain("flowchart TB");
  });
});

/** the same address in the eu-west-1 and eu-west-2 roots of prod, and in the staging root */
function twoRegions() {
  return parsed({
    nodes: [
      node({
        type: "aws_vpc",
        id: "vpc-1",
        address: "aws_vpc.main",
        environment: "prod",
        root: "aws/123456789012/eu-west-1",
      }),
      node({
        type: "aws_vpc",
        id: "vpc-2",
        address: "aws_vpc.main",
        environment: "prod",
        root: "aws/123456789012/eu-west-2",
      }),
      node({
        type: "aws_subnet",
        id: "sub-1",
        address: "aws_subnet.a",
        environment: "prod",
        root: "aws/123456789012/eu-west-1",
      }),
      node({
        type: "aws_subnet",
        id: "sub-2",
        address: "aws_subnet.a",
        environment: "prod",
        root: "aws/123456789012/eu-west-2",
      }),
      node({
        type: "aws_vpc",
        id: "vpc-stg",
        address: "aws_vpc.main",
        environment: "staging",
        root: "aws/210987654321/eu-west-2",
      }),
    ],
    edges: [
      { from: 2, to: 0 },
      { from: 3, to: 1 },
    ],
  });
}

describe("the same address in two roots of one environment", () => {
  const vpc = (file?: string) => ({
    address: "aws_vpc.main",
    severity: "high",
    rule_id: "r",
    ...(file === undefined ? {} : { file }),
  });
  const ids = (file?: string) =>
    findingsDocument(twoRegions(), [vpc(file)]).findings.map((f) => f.id);

  it("puts a finding on the node of the root its file is in", () => {
    expect(ids("infra/aws/123456789012/eu-west-2/main.tf")).toEqual(["vpc-2"]);
    expect(ids("aws/123456789012/eu-west-1/network/main.tf")).toEqual(["vpc-1"]);
    expect(ids("aws\\123456789012\\EU-WEST-1\\main.tf")).toEqual(["vpc-1"]);
  });

  it("takes the root when the environment is not in the path, and when it is", () => {
    expect(ids("envs/prod/aws/123456789012/eu-west-2/main.tf")).toEqual(["vpc-2"]);
    expect(ids("aws/210987654321/eu-west-2/main.tf")).toEqual(["vpc-stg"]);
  });

  it("marks none when the file does not say which root, even if it says the environment", () => {
    expect(ids("envs/prod/main.tf")).toEqual([]);
    expect(ids("main.tf")).toEqual([]);
    expect(ids()).toEqual([]);
    // a directory that only starts like the root's last part is not it
    expect(ids("aws/123456789012/eu-west-2-old/main.tf")).toEqual([]);
    // the root is directories, not the name of the file
    expect(ids("aws/123456789012/eu-west-2")).toEqual([]);
  });

  it("does not take a root whose hash is not a directory of the path", () => {
    const graph = parsed({
      nodes: twoRegions().nodes.map((n) => (n.root ? { ...n, root: `h${n.id}` } : n)),
      edges: [],
    });
    expect(findingsDocument(graph, [vpc("aws/123456789012/eu-west-2/main.tf")]).findings).toEqual(
      [],
    );
  });

  it("takes the deepest root when a root is inside another", () => {
    const graph = parsed({
      nodes: [
        node({ type: "aws_vpc", id: "outer", address: "aws_vpc.main", root: "aws" }),
        node({ type: "aws_vpc", id: "inner", address: "aws_vpc.main", root: "aws/eu-west-2" }),
      ],
      edges: [],
    });
    expect(
      findingsDocument(graph, [vpc("aws/eu-west-2/main.tf")]).findings.map((f) => f.id),
    ).toEqual(["inner"]);
    expect(findingsDocument(graph, [vpc("aws/main.tf")]).findings.map((f) => f.id)).toEqual([
      "outer",
    ]);
  });

  it("draws the neighbourhood of the root that changed, not of both", () => {
    const picked = pickNodes(twoRegions(), [
      { address: "aws_vpc.main", file: "aws/123456789012/eu-west-1/main.tf" },
    ]);
    expect([...picked].sort()).toEqual([0, 2]);
    expect(pickNodes(twoRegions(), ["aws_vpc.main"]).size).toBe(0);
  });

  it("falls back to the environment when the graph names no roots, as before", () => {
    const noRoots = parsed({
      nodes: twoRegions().nodes.map(({ root: _root, ...n }) => n),
      edges: [],
    });
    expect(
      findingsDocument(noRoots, [vpc("envs/staging/main.tf")]).findings.map((f) => f.id),
    ).toEqual(["vpc-stg"]);
    // the two prod roots cannot be told apart without roots, so both are marked, as they were before roots existed
    expect(findingsDocument(noRoots, [vpc("envs/prod/main.tf")]).findings.map((f) => f.id)).toEqual(
      ["vpc-1", "vpc-2"],
    );
  });

  it("gives the renderer the graph with its roots, and places the finding on its own node", async () => {
    const out = await renderReviewDiagram(
      {
        cwd: "/repo",
        baseSha: "b".repeat(40),
        headSha: "h".repeat(40),
        introduced: [
          finding("aws_vpc.main", "high", "trivy:AVD-1", "aws/123456789012/eu-west-2/main.tf"),
        ],
        bodyLength: 0,
      },
      {
        readGraph: () => JSON.stringify(twoRegions()),
        changed: async () => [],
        render: async (args) => {
          const findings = JSON.parse(readFileSync(args[3] as string, "utf8"));
          const graph = JSON.parse(readFileSync(args[1] as string, "utf8"));
          expect(findings.findings).toEqual([
            { severity: "high", rule_id: "trivy:AVD-1", type: "aws_vpc", id: "vpc-2" },
          ]);
          expect(graph.nodes.map((n: { id: string }) => n.id)).toEqual(["vpc-2", "sub-2"]);
          // the pinned renderer reads roots since Arkwarden Diagram CLI 0.2.0, so they are passed on
          expect(
            graph.nodes.every((n: Record<string, unknown>) => typeof n.root === "string"),
          ).toBe(true);
          return { status: 0, stdout: "flowchart TB\n  n0\n", stderr: "", missing: false };
        },
      },
    );
    expect(out).toContain("flowchart TB");
  });

  it("refuses a graph whose root is not text", () => {
    const bad = twoRegions();
    (bad.nodes[0] as Record<string, unknown>).root = 3;
    expect(parseGraph(JSON.stringify(bad))).toBeNull();
    expect(parseGraph(JSON.stringify(twoRegions()))).not.toBeNull();
  });
});

describe("refuseDiagram", () => {
  it("lets a diagram through at the limit and refuses one past it", () => {
    expect(refuseDiagram("a".repeat(DIAGRAM_MAX_CHARS))).toBeNull();
    expect(refuseDiagram("a".repeat(DIAGRAM_MAX_CHARS + 1))).toMatch(/more than 45000/);
    expect(DIAGRAM_MAX_CHARS).toBe(45_000);
  });

  it("refuses a smaller limit it is given", () => {
    expect(refuseDiagram("a".repeat(11), 10)).toMatch(/more than 10/);
  });

  it.each([
    ["backtick", "flowchart TB\n```\nn0"],
    ["longer backtick", 'flowchart TB\n  n0["````"]'],
    ["tilde", "flowchart TB\n~~~\nn0"],
  ])("refuses a %s fence", (_name, text) => {
    expect(refuseDiagram(text)).toBe("the diagram holds a code fence");
  });

  it("allows one or two backticks, which close nothing", () => {
    expect(refuseDiagram('flowchart TB\n  n0["a `b` ``c``"]')).toBeNull();
  });

  it("refuses nothing at all", () => {
    expect(refuseDiagram("  \n")).toMatch(/wrote nothing/);
  });
});

describe("diagramSection", () => {
  it("is a collapsed section with the diagram in a mermaid fence", () => {
    expect(diagramSection("flowchart TB\n  n0\n")).toBe(
      "\n\n<details><summary>Diagram of the changed resources</summary>\n\n```mermaid\nflowchart TB\n  n0\n```\n\n</details>",
    );
  });
});

describe("readGraphFile", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "diagram-test-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const put = (text: string) => {
    mkdirSync(join(root, "_reports", "evidence"), { recursive: true });
    writeFileSync(join(root, DIAGRAM_GRAPH_PATH), text);
  };

  it("is null when the checkout has no graph, with or without the directory", () => {
    expect(readGraphFile(root)).toBeNull();
    mkdirSync(join(root, "_reports", "evidence"), { recursive: true });
    expect(readGraphFile(root)).toBeNull();
  });

  it("reads the graph", () => {
    put('{"a":1}');
    expect(readGraphFile(root)).toBe('{"a":1}');
  });

  it("refuses a link, even to a file inside the checkout", () => {
    writeFileSync(join(root, "real.json"), "{}");
    mkdirSync(join(root, "_reports", "evidence"), { recursive: true });
    symlinkSync(join(root, "real.json"), join(root, DIAGRAM_GRAPH_PATH));
    expect(() => readGraphFile(root)).toThrow(/not a regular file/);
  });

  it("refuses a graph reached through a directory link that leaves the checkout", () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "diagram-elsewhere-"));
    try {
      mkdirSync(join(elsewhere, "evidence"));
      writeFileSync(join(elsewhere, "evidence", "graph.json"), "{}");
      symlinkSync(elsewhere, join(root, "_reports"));
      expect(() => readGraphFile(root)).toThrow(/outside the checkout/);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("refuses a graph larger than it reads", () => {
    put("x".repeat(8 * 1024 * 1024 + 1));
    expect(() => readGraphFile(root)).toThrow(/larger than/);
  });
});

describe("renderReviewDiagram", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  let seen: { args: string[]; graph: ReturnType<typeof graphDoc>; findings: unknown } | undefined;

  const input = (over: Record<string, unknown> = {}) => ({
    cwd: "/repo",
    baseSha: "b".repeat(40),
    headSha: "h".repeat(40),
    introduced: [finding("aws_instance.web", "critical"), finding(null, "high")],
    bodyLength: 1_000,
    ...over,
  });

  const deps = (over: Partial<DiagramDeps> = {}): DiagramDeps => ({
    readGraph: () => JSON.stringify(graphDoc()),
    changed: async () => [{ address: "aws_iam_role.app", file: "main.tf" }],
    render: async (args) => {
      seen = {
        args,
        graph: JSON.parse(readFileSync(args[1] as string, "utf8")),
        findings: JSON.parse(readFileSync(args[3] as string, "utf8")),
      };
      return { status: 0, stdout: "flowchart TB\n  n0\n", stderr: "", missing: false };
    },
    ...over,
  });

  beforeEach(() => {
    seen = undefined;
    resetDiagramWarning();
    warn = vi.spyOn(log, "warning").mockImplementation(() => {});
    vi.spyOn(log, "debug").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("draws the changed resources and their neighbours, with the findings on their nodes", async () => {
    const out = await renderReviewDiagram(input(), deps());
    expect(out).toContain("<details><summary>Diagram of the changed resources</summary>");
    expect(out).toContain("```mermaid\nflowchart TB\n  n0\n```");
    expect(seen?.args.filter((_, i) => i !== 1 && i !== 3)).toEqual([
      "graph",
      "--findings",
      "-f",
      "mermaid",
    ]);
    // the instance (finding), the role (changed in the diff), the key the instance refers to
    expect(seen?.graph.nodes.map((n) => (n as { id?: string }).id).filter(Boolean)).toEqual([
      "key-1",
      "role-a",
      "i-1",
    ]);
    expect(seen?.findings).toEqual({
      findings: [{ severity: "critical", rule_id: "trivy:AVD-1", type: "aws_instance", id: "i-1" }],
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("draws from the findings alone when the diff cannot be read", async () => {
    const out = await renderReviewDiagram(
      input(),
      deps({
        changed: async () => {
          throw new Error("bad revision");
        },
      }),
    );
    expect(out).toContain("```mermaid");
    expect(warn).not.toHaveBeenCalled();
  });

  it("adds nothing, and says nothing, when the checkout has no graph", async () => {
    const render = vi.fn();
    expect(await renderReviewDiagram(input(), deps({ readGraph: () => null, render }))).toBe("");
    expect(render).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("adds nothing when the graph's addresses are hashed or dropped", async () => {
    for (const addresses of ["hashed", "dropped"]) {
      const text = JSON.stringify(
        graphDoc({ redaction: { ids_hashed: true, hash_alg: "hmac-sha256", addresses } }),
      );
      expect(await renderReviewDiagram(input(), deps({ readGraph: () => text }))).toBe("");
    }
    expect(seen).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it("adds nothing when none of the changed resources is in the graph", async () => {
    const out = await renderReviewDiagram(
      input({ introduced: [finding("aws_s3_bucket.other", "high")] }),
      deps({ changed: async () => [] }),
    );
    expect(out).toBe("");
    expect(warn).not.toHaveBeenCalled();
  });

  it("warns once, and adds nothing, for a graph that is not one", async () => {
    expect(await renderReviewDiagram(input(), deps({ readGraph: () => '{"nodes":[]}' }))).toBe("");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("posted without one");
  });

  it("warns once, and adds nothing, when the graph cannot be read", async () => {
    const readGraph = () => {
      throw new Error("not a regular file");
    };
    expect(await renderReviewDiagram(input(), deps({ readGraph }))).toBe("");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("warns once, and adds nothing, when the renderer is not available", async () => {
    const render = async () => ({ status: -1, stdout: "", stderr: "", missing: true });
    expect(await renderReviewDiagram(input(), deps({ render }))).toBe("");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("not available");
  });

  it("does not repeat a warning for the next review in the same run", async () => {
    const render = async () => ({ status: -1, stdout: "", stderr: "", missing: true });
    await renderReviewDiagram(input(), deps({ render }));
    await renderReviewDiagram(input(), deps({ render }));
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("keeps what the renderer printed on failure out of the log", async () => {
    const render = async () => ({
      status: 1,
      stdout: "",
      stderr: "bad node secret-bucket-name",
      missing: false,
    });
    expect(await renderReviewDiagram(input(), deps({ render }))).toBe("");
    expect(String(warn.mock.calls[0]?.[0])).toContain("exited with 1");
    expect(String(warn.mock.calls[0]?.[0])).not.toContain("secret-bucket-name");
  });

  it("warns once, and draws nothing, when the runner cannot sandbox the renderer", async () => {
    const render = async () => ({
      status: -1,
      stdout: "",
      stderr: "not run: no unshare",
      missing: false,
      refused: true as const,
    });
    expect(await renderReviewDiagram(input(), deps({ render }))).toBe("");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("cannot sandbox");
    expect(String(warn.mock.calls[0]?.[0])).not.toContain("no unshare");
  });

  it("warns once, and draws nothing, when the renderer runs out of time", async () => {
    const render = async () => ({
      status: -1,
      stdout: "",
      stderr: "node timed out",
      missing: false,
    });
    expect(await renderReviewDiagram(input(), deps({ render }))).toBe("");
    expect(String(warn.mock.calls[0]?.[0])).toContain("did not complete");
  });

  it("leaves the event loop free while the renderer works", async () => {
    let release: (() => void) | undefined;
    const render = () =>
      new Promise<RunResult>((resolve) => {
        release = () =>
          resolve({ status: 0, stdout: "flowchart TB\n  n0\n", stderr: "", missing: false });
      });
    const drawing = renderReviewDiagram(input(), deps({ render }));
    // a timer set while the renderer is "running" fires before it finishes
    let ticked = false;
    await new Promise<void>((resolve) =>
      setTimeout(() => {
        ticked = true;
        resolve();
      }, 5),
    );
    expect(ticked).toBe(true);
    release?.();
    expect(await drawing).toContain("flowchart TB");
  });

  it("refuses a diagram that holds a code fence", async () => {
    const render = async () => ({
      status: 0,
      stdout: "flowchart TB\n```\n",
      stderr: "",
      missing: false,
    });
    expect(await renderReviewDiagram(input(), deps({ render }))).toBe("");
    expect(String(warn.mock.calls[0]?.[0])).toContain("code fence");
  });

  it("refuses a diagram over 45,000 characters", async () => {
    const render = async () => ({
      status: 0,
      stdout: "a".repeat(45_001),
      stderr: "",
      missing: false,
    });
    expect(await renderReviewDiagram(input(), deps({ render }))).toBe("");
    expect(String(warn.mock.calls[0]?.[0])).toContain("more than 45000");
  });

  it("refuses a diagram the review body has no room for", async () => {
    const render = async () => ({
      status: 0,
      stdout: "a".repeat(10_000),
      stderr: "",
      missing: false,
    });
    expect(await renderReviewDiagram(input({ bodyLength: 55_000 }), deps({ render }))).toBe("");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("never throws, whatever a dependency does", async () => {
    const changed = async () => {
      throw "not an error";
    };
    const render = async () => {
      throw new Error("spawn failed");
    };
    await expect(renderReviewDiagram(input(), deps({ changed, render }))).resolves.toBe("");
  });
});

describe("prepareDiagramRenderer", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    resetDiagramWarning();
    warn = vi.spyOn(log, "warning").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  const deps = (fetchMock: ReturnType<typeof vi.fn>) => ({
    fetch: fetchMock as unknown as typeof fetch,
    timeoutMs: 1_000,
  });

  it("makes no request when the diagram is off", async () => {
    const fetchMock = vi.fn();
    await prepareDiagramRenderer(false, deps(fetchMock));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("warns once about a failed fetch, and the review then draws nothing without a second warning", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("getaddrinfo ENOTFOUND"));
    await prepareDiagramRenderer(true, deps(fetchMock));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("posted without one");
    const out = await renderReviewDiagram(
      {
        cwd: "/repo",
        baseSha: "b".repeat(40),
        headSha: "h".repeat(40),
        introduced: [finding("aws_instance.web", "critical")],
        bodyLength: 0,
      },
      { readGraph: () => JSON.stringify(graphDoc()), changed: async () => [] },
    );
    expect(out).toBe("");
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("runRenderer", () => {
  const BYTES = new TextEncoder().encode("export default 1;");

  beforeEach(() => {
    resetDiagramWarning();
    treeTools.runTreeToolSandboxed.mockReset();
  });
  afterEach(() => vi.restoreAllMocks());

  const fetching = () => ({
    fetch: vi.fn() as unknown as typeof fetch,
    timeoutMs: 1_000,
  });

  it("is missing until a renderer was fetched, and starts nothing", async () => {
    const result = await runRenderer(["graph", "g.json"], "/tmp/x");
    expect(result.missing).toBe(true);
    expect(treeTools.runTreeToolSandboxed).not.toHaveBeenCalled();
  });

  it("runs the checked bytes in the sandbox with no network and a short timeout, off the event loop", async () => {
    vi.spyOn(diagramRendererModule, "fetchDiagramRenderer").mockResolvedValue(BYTES);
    await prepareDiagramRenderer(true, fetching());
    let finish: ((r: RunResult) => void) | undefined;
    treeTools.runTreeToolSandboxed.mockImplementation(
      () => new Promise<RunResult>((resolve) => (finish = resolve)),
    );
    const running = runRenderer(["graph", "g.json", "-f", "mermaid"], "/tmp/x");
    // it is a promise: nothing blocked while the sandboxed process works
    expect(running).toBeInstanceOf(Promise);
    expect(treeTools.runTreeToolSandboxed).toHaveBeenCalledTimes(1);
    const [cmd, args, cwd, env, network, timeout, input] = treeTools.runTreeToolSandboxed.mock
      .calls[0] as [string, string[], string, unknown, string, number, Uint8Array];
    expect(cmd).toBe(process.execPath);
    expect(args).toEqual(["--input-type=module", "-", "graph", "g.json", "-f", "mermaid"]);
    expect(cwd).toBe("/tmp/x");
    expect(env).toBeUndefined();
    expect(network).toBe("none");
    expect(timeout).toBe(RENDERER_TIMEOUT_MS);
    expect(timeout).toBeLessThanOrEqual(60_000);
    expect(input).toBe(BYTES);
    finish?.({ status: 0, stdout: "ok", stderr: "", missing: false });
    expect((await running).stdout).toBe("ok");
  });
});
