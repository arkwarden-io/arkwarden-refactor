/**
 * The diagram a review can carry: the resources the pull request changes, as a Mermaid
 * flowchart, with the nodes that have findings marked by severity. Opt-in (the `diagram`
 * input) and best-effort: the review is the product, the picture is a convenience, so
 * every way this can go wrong ends in one warning in the log and no diagram, never in a
 * failed review.
 *
 * WHERE THE PICTURE COMES FROM. A repository that imported its estate with infraharvest
 * and signed the evidence keeps the graph of it in `_reports/evidence/graph.json`
 * (`infraharvest/graph/v1`). This module cuts that graph down to the changed resources and
 * the ones they refer to or are referred to by, lays the review's introduced findings over
 * it, and hands both to the renderer, a separate program the action downloads itself
 * when the input is on (`diagramRenderer.ts`: pinned by URL and sha256, checked once, when
 * it is fetched; the bytes then stay in this process's memory and reach each run on its
 * stdin, so there is no file to swap). The renderer is never imported: it runs as a child
 * process of `node` in the engine's sandbox with no network, for no more than
 * `RENDERER_TIMEOUT_MS`, and asynchronously, because the engine's event loop also serves the
 * MCP and gate servers, and a graph from a pull request can make the renderer slow.
 *
 * WHAT IS UNTRUSTED. The graph is a file from the pull request's head, so it is read as
 * data: a regular file inside the checkout, capped in size, checked for its shape before
 * anything is done with it. What the renderer writes goes into a code fence in a comment,
 * so it is refused when it holds a fence of its own, and when it is longer than GitHub
 * draws.
 */
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { errorMessage } from "@infraweaver-io/core/errors";
import { summarizeTerraformResourceDiff } from "#app/mcp/changeSummary";
import { fetchDiagramRenderer, type RendererFetchDeps } from "#app/mcp/terraform/diagramRenderer";
import type { DeltaFinding } from "#app/mcp/terraform/scanDelta";
import type { RunResult } from "#app/mcp/terraform/subprocess";
import { runTreeToolSandboxed } from "#app/mcp/terraform/treeTools";
import { log } from "#app/utils/cli";
import { gitExecAsync } from "#app/utils/gitExec";

/** Where an infraharvest run with signed evidence keeps its graph, in the checkout. */
export const DIAGRAM_GRAPH_PATH = "_reports/evidence/graph.json";

/** The most characters of Mermaid the review carries; GitHub draws no more than about this. */
export const DIAGRAM_MAX_CHARS = 45_000;

/** A graph larger than this is not read: the largest estates are far below it. */
const MAX_GRAPH_BYTES = 8 * 1024 * 1024;

const GRAPH_SCHEMA = "infraharvest/graph/v1";

/** GitHub's limit on a review body. */
const REVIEW_BODY_LIMIT = 65_536;

/** Kept free for the footer, the fix links and the notes written after the diagram. */
const BODY_RESERVE = 4_000;

/** The node of a graph, as far as the diagram reads it. */
interface GraphNode {
  kind: "resource" | "module";
  type?: string;
  id?: string;
  account: string;
  address?: string;
  module_address?: string;
  parent?: number;
  [field: string]: unknown;
}

interface GraphDoc {
  schema: string;
  nodes: GraphNode[];
  edges: { from: number; to: number }[];
  redaction?: { addresses?: string };
  [field: string]: unknown;
}

/** One finding to lay over the graph. */
export interface DiagramFinding {
  /** the address of the resource it sits in */
  address: string;
  severity: string;
  rule_id: string;
}

let warned = false;

/** One warning per process: a review that is retried does not repeat it. */
function warnOnce(message: string): void {
  if (warned) return;
  warned = true;
  log.warning(`» diagram: ${message}; the review is posted without one`);
}

/** Test seam: forget that a warning was given, and the renderer that was fetched. */
export function resetDiagramWarning(): void {
  warned = false;
  rendererBytes = null;
}

/** The fetched renderer, or null when none was asked for or the fetch failed. */
let rendererBytes: Uint8Array | null = null;

/**
 * Fetch the pinned renderer, once the review is known to want a diagram. Called by the action
 * process before the model runs, with `enabled` false (the `diagram` input is off, or the run
 * is no pull-request review) it does nothing, and makes no request. A failed or slow download, or
 * a file that is not the pin, is one warning and no renderer: the review never fails for it.
 */
export async function prepareDiagramRenderer(
  enabled: boolean,
  deps?: RendererFetchDeps,
): Promise<void> {
  if (!enabled) return;
  try {
    rendererBytes = await fetchDiagramRenderer(deps);
  } catch (err) {
    rendererBytes = null;
    warnOnce(errorMessage(err));
  }
}

/**
 * The longest a drawing may take. The graph is cut to the changed resources first, and the
 * renderer draws a few hundred nodes in well under a second; a review is not held up longer
 * than this for a picture.
 */
export const RENDERER_TIMEOUT_MS = 30_000;

/**
 * Run the fetched renderer as its own `node` process, its checked bytes given on stdin, in the
 * engine's sandbox with no network (the shell's namespaces and seals, a throwaway home, no
 * credentials). It reads the graph and findings files in `cwd` and prints the diagram. Never on the
 * host in CI: a runner that cannot give the sandbox reports `refused`.
 */
export function runRenderer(args: string[], cwd: string): Promise<RunResult> {
  if (!rendererBytes) {
    return Promise.resolve({ status: -1, stdout: "", stderr: "", missing: true });
  }
  return runTreeToolSandboxed(
    process.execPath,
    ["--input-type=module", "-", ...args],
    cwd,
    undefined,
    "none",
    RENDERER_TIMEOUT_MS,
    rendererBytes,
  );
}

/** `aws_s3_bucket.x["a"]` and `aws_s3_bucket.x` name the same block. */
function withoutKeys(address: string): string {
  return address.replace(/\[[^\]]*\]/g, "");
}

function isIndex(value: unknown, length: number): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) < length;
}

/**
 * The graph in `text`, or null when it is not an `infraharvest/graph/v1` document: the
 * arrays are arrays, every node has the fields the cut-down graph and the renderer need,
 * and every index points at a node.
 */
export function parseGraph(text: string): GraphDoc | null {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof doc !== "object" || doc === null) return null;
  const graph = doc as Partial<GraphDoc>;
  if (graph.schema !== GRAPH_SCHEMA) return null;
  if (!Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) return null;
  const count = graph.nodes.length;
  for (const node of graph.nodes) {
    if (typeof node !== "object" || node === null) return null;
    if (node.kind !== "resource" && node.kind !== "module") return null;
    if (typeof node.account !== "string") return null;
    if (node.address !== undefined && typeof node.address !== "string") return null;
    if (node.module_address !== undefined && typeof node.module_address !== "string") return null;
    if (node.parent !== undefined && !isIndex(node.parent, count)) return null;
  }
  for (const edge of graph.edges) {
    if (typeof edge !== "object" || edge === null) return null;
    if (!isIndex(edge.from, count) || !isIndex(edge.to, count)) return null;
  }
  return graph as GraphDoc;
}

/** The indexes of the nodes that carry `address`, a resource's or a module call's. */
function nodesAt(graph: GraphDoc, address: string): number[] {
  const wanted = withoutKeys(address);
  const found: number[] = [];
  graph.nodes.forEach((node, index) => {
    const own = node.kind === "module" ? node.module_address : node.address;
    if (own !== undefined && withoutKeys(own) === wanted) found.push(index);
  });
  return found;
}

/**
 * The nodes the picture is about: those at `addresses`, a module call's resources with it,
 * then the nodes one reference away in either direction, and the module call each node
 * is in.
 */
export function pickNodes(graph: GraphDoc, addresses: readonly string[]): Set<number> {
  const seeds = new Set<number>();
  for (const address of addresses) {
    for (const index of nodesAt(graph, address)) {
      seeds.add(index);
      if (graph.nodes[index]?.kind === "module") {
        graph.nodes.forEach((node, child) => {
          if (node.parent === index) seeds.add(child);
        });
      }
    }
  }
  const picked = new Set(seeds);
  for (const { from, to } of graph.edges) {
    if (seeds.has(from)) picked.add(to);
    if (seeds.has(to)) picked.add(from);
  }
  for (const index of [...picked]) {
    const parent = graph.nodes[index]?.parent;
    if (parent !== undefined) picked.add(parent);
  }
  return picked;
}

/** The graph with only the `keep` nodes, renumbered, and the old index of each new one. */
export function cutGraph(
  graph: GraphDoc,
  keep: ReadonlySet<number>,
): { graph: GraphDoc; old: number[] } {
  const old = [...keep].sort((a, b) => a - b);
  const renumbered = new Map(old.map((index, next) => [index, next]));
  const nodes = old.map((index) => {
    const { parent, ...node } = graph.nodes[index] as GraphNode;
    const moved = parent === undefined ? undefined : renumbered.get(parent);
    return moved === undefined ? node : { ...node, parent: moved };
  }) as GraphNode[];
  const edges = graph.edges.flatMap(({ from, to }) => {
    const a = renumbered.get(from);
    const b = renumbered.get(to);
    return a === undefined || b === undefined ? [] : [{ from: a, to: b }];
  });
  return { graph: { ...graph, nodes, edges }, old };
}

/**
 * The findings in the form the renderer places on a node: the severity, the rule, and the
 * type and id of the node. A finding whose address is not a node of `graph` is left out.
 */
export function findingsDocument(
  graph: GraphDoc,
  findings: readonly DiagramFinding[],
): { findings: { severity: string; rule_id: string; type: string; id: string }[] } {
  const seen = new Set<string>();
  const out: { severity: string; rule_id: string; type: string; id: string }[] = [];
  for (const finding of findings) {
    for (const index of nodesAt(graph, finding.address)) {
      const node = graph.nodes[index];
      if (node?.kind !== "resource" || !node.type || !node.id) continue;
      const key = `${index}\0${finding.rule_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        severity: finding.severity,
        rule_id: finding.rule_id,
        type: node.type,
        id: node.id,
      });
    }
  }
  return { findings: out };
}

/** Why `text` may not go into a review, or null when it may. */
export function refuseDiagram(text: string, limit = DIAGRAM_MAX_CHARS): string | null {
  if (text.trim() === "") return "the renderer wrote nothing";
  // a fence of either kind would end the one the diagram goes in, and the rest would be
  // read as the review's own markdown
  if (/`{3,}|~{3,}/.test(text)) return "the diagram holds a code fence";
  if (text.length > limit) return `the diagram has ${text.length} characters, more than ${limit}`;
  return null;
}

/** The collapsible section a diagram goes into. */
export function diagramSection(mermaid: string): string {
  return [
    "",
    "",
    "<details><summary>Diagram of the changed resources</summary>",
    "",
    "```mermaid",
    mermaid.trim(),
    "```",
    "",
    "</details>",
  ].join("\n");
}

/**
 * The graph file of the checkout at `cwd`, or null when there is none. It must be a regular
 * file, not a link, and must resolve to a place inside the checkout, so a pull request cannot
 * point it at a file elsewhere on the runner. Throws when it is there and cannot be used.
 */
export function readGraphFile(cwd: string): string | null {
  const path = join(cwd, DIAGRAM_GRAPH_PATH);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch (err) {
    if (
      (err as NodeJS.ErrnoException).code === "ENOENT" ||
      (err as NodeJS.ErrnoException).code === "ENOTDIR"
    ) {
      return null;
    }
    throw err;
  }
  if (!stat.isFile()) throw new Error(`${DIAGRAM_GRAPH_PATH} is not a regular file`);
  const root = realpathSync(cwd);
  if (!realpathSync(path).startsWith(root + sep)) {
    throw new Error(`${DIAGRAM_GRAPH_PATH} is outside the checkout`);
  }
  if (stat.size > MAX_GRAPH_BYTES)
    throw new Error(`${DIAGRAM_GRAPH_PATH} is larger than ${MAX_GRAPH_BYTES} bytes`);
  return readFileSync(path, "utf8");
}

/** The addresses of the blocks a pull request adds or removes, from `git diff base head`. */
async function changedAddresses(base: string, head: string): Promise<string[]> {
  const diff = await gitExecAsync(["diff", base, head, "--", "*.tf", "*.tofu"], { log: false });
  const { added, removed } = summarizeTerraformResourceDiff(diff);
  return [...added, ...removed];
}

/** What `renderReviewDiagram` does outside itself; replaced in tests. */
export interface DiagramDeps {
  readGraph: (cwd: string) => string | null;
  changed: (base: string, head: string) => Promise<string[]>;
  render: (args: string[], cwd: string) => Promise<RunResult>;
}

const defaultDeps: DiagramDeps = {
  readGraph: readGraphFile,
  changed: changedAddresses,
  render: runRenderer,
};

export interface DiagramInput {
  /** the checkout the review is of */
  cwd: string;
  baseSha: string;
  headSha: string;
  /** the findings the pull request introduces */
  introduced: readonly DeltaFinding[];
  /** characters of the review body already used */
  bodyLength: number;
}

/**
 * The section to add to the review body, or "" for none. Never throws: a graph that is not
 * there is no diagram, anything else that goes wrong is one warning.
 */
export async function renderReviewDiagram(
  input: DiagramInput,
  overrides: Partial<DiagramDeps> = {},
): Promise<string> {
  const deps: DiagramDeps = { ...defaultDeps, ...overrides };
  let dir: string | undefined;
  try {
    const text = deps.readGraph(input.cwd);
    if (text === null) {
      log.debug(`» diagram: no ${DIAGRAM_GRAPH_PATH} in this checkout`);
      return "";
    }
    const graph = parseGraph(text);
    if (!graph) throw new Error(`${DIAGRAM_GRAPH_PATH} is not an ${GRAPH_SCHEMA} document`);
    if (graph.redaction?.addresses === "hashed" || graph.redaction?.addresses === "dropped") {
      log.debug("» diagram: the graph has no plain addresses to match the review's findings to");
      return "";
    }

    const findings = input.introduced.flatMap((f) =>
      f.address === null
        ? []
        : [{ address: f.address, severity: f.concern.severity, rule_id: f.concern.rule_id }],
    );
    let changed: string[] = [];
    try {
      changed = await deps.changed(input.baseSha, input.headSha);
    } catch (err) {
      // the findings still say which resources matter
      log.debug(`» diagram: could not list the blocks the diff changes (${errorMessage(err)})`);
    }
    const picked = pickNodes(graph, [...findings.map((f) => f.address), ...changed]);
    if (picked.size === 0) {
      log.debug("» diagram: none of the changed resources is in the graph");
      return "";
    }

    const cut = cutGraph(graph, picked).graph;
    dir = mkdtempSync(join(tmpdir(), "graph-diagram-"));
    const graphFile = join(dir, "graph.json");
    const findingsFile = join(dir, "findings.json");
    writeFileSync(graphFile, JSON.stringify(cut));
    writeFileSync(findingsFile, JSON.stringify(findingsDocument(cut, findings)));

    const result = await deps.render(
      ["graph", graphFile, "--findings", findingsFile, "-f", "mermaid"],
      dir,
    );
    if (result.missing) throw new Error("the diagram renderer is not available");
    if (result.refused) {
      throw new Error("this runner cannot sandbox the diagram renderer, so it was not run");
    }
    if (result.status === -1) {
      throw new Error(
        `the diagram renderer did not complete (it ran over ${RENDERER_TIMEOUT_MS / 1000}s, or could not start)`,
      );
    }
    if (result.status !== 0) {
      // what the renderer says can hold names from the graph: the exit code is enough
      throw new Error(`the diagram renderer exited with ${result.status}`);
    }

    const room = REVIEW_BODY_LIMIT - BODY_RESERVE - input.bodyLength;
    const refusal = refuseDiagram(result.stdout, Math.min(DIAGRAM_MAX_CHARS, Math.max(0, room)));
    if (refusal) throw new Error(refusal);
    return diagramSection(result.stdout);
  } catch (err) {
    warnOnce(errorMessage(err));
    return "";
  } finally {
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // a temp directory that stays is not worth a failed review
      }
    }
  }
}
