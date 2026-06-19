/**
 * Instant HCL → architecture diagram (the smallest real slice of the Preview
 * pillar, feature 41). Parses the workspace's `resource`/`module`/`data`
 * declarations into nodes and the address references between them into edges, and
 * emits a deterministic **Mermaid** graph that renders in a PR/dashboard with no
 * cloud and no apply.
 *
 * SCOPE: this is a structural diagram from a regex/brace scan, not a full HCL
 * evaluation — it shows what the code DECLARES and how the blocks reference each
 * other (`aws_subnet.main.id`, `module.network.vpc_id`). It never runs Terraform.
 * The richer Preview pillar (Floci emulated "stand it up", diagram ingestion,
 * narrate-back) is the multi-week remainder; this proves the wedge.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { walkTfFiles } from "#app/mcp/modules";
import { resolveWithinCwd } from "#app/mcp/pathSafety";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { log } from "#app/utils/cli";

export interface DiagramNode {
  /** stable id used in the Mermaid graph (sanitised address). */
  id: string;
  /** the Terraform address, e.g. `aws_s3_bucket.data` or `module.network`. */
  address: string;
  kind: "resource" | "data" | "module";
  /** the resource/data type, or the module name. */
  type: string;
}

export interface DiagramEdge {
  from: string; // node id
  to: string; // node id
}

export interface ResourceDiagram {
  nodes: DiagramNode[];
  edges: DiagramEdge[];
  mermaid: string;
}

const BLOCK_HEADER =
  /^\s*(resource|data)\s+"([A-Za-z0-9_-]+)"\s+"([A-Za-z0-9_-]+)"\s*\{|^\s*(module)\s+"([A-Za-z0-9_-]+)"\s*\{/;

function sanitise(address: string): string {
  return address.replace(/[^A-Za-z0-9_]/g, "_");
}

interface Block {
  node: DiagramNode;
  body: string;
}

/** Parse top-level resource/data/module blocks with their bodies via brace depth
 *  (string- and comment-naive but robust enough for a structural diagram). */
function parseBlocks(content: string): Block[] {
  const blocks: Block[] = [];
  const lines = content.split(/\r?\n/);
  let current: { node: DiagramNode; bodyLines: string[]; depth: number } | null = null;

  for (const line of lines) {
    if (!current) {
      const m = line.match(BLOCK_HEADER);
      if (!m) continue;
      const node: DiagramNode = m[1]
        ? { kind: m[1] === "data" ? "data" : "resource", type: m[2] ?? "", id: "", address: "" }
        : { kind: "module", type: m[5] ?? "", id: "", address: "" };
      const address = m[1] ? `${m[2]}.${m[3]}` : `module.${m[5]}`;
      node.address = address;
      node.id = sanitise(address);
      // count braces on the header line itself (it opens with `{`).
      const depth = (line.match(/\{/g)?.length ?? 0) - (line.match(/\}/g)?.length ?? 0);
      current = { node, bodyLines: [], depth };
      if (current.depth <= 0) {
        blocks.push({ node, body: "" });
        current = null;
      }
      continue;
    }
    current.depth += (line.match(/\{/g)?.length ?? 0) - (line.match(/\}/g)?.length ?? 0);
    if (current.depth <= 0) {
      blocks.push({ node: current.node, body: current.bodyLines.join("\n") });
      current = null;
    } else {
      current.bodyLines.push(line);
    }
  }
  return blocks;
}

/**
 * Build the structural diagram from a set of Terraform files. Pure (files in,
 * diagram out) so it is unit-testable without a real tree. Edges are drawn when a
 * block's body references another declared node's address (resource `type.name`
 * or `module.name`); self-references and references to undeclared addresses are
 * dropped.
 */
export function buildResourceDiagram(files: { path: string; content: string }[]): ResourceDiagram {
  const blocks = files.flatMap((f) => parseBlocks(f.content));
  const nodes = blocks.map((b) => b.node);

  const edgeKeys = new Set<string>();
  const edges: DiagramEdge[] = [];
  for (const b of blocks) {
    for (const other of nodes) {
      if (other.address === b.node.address) continue;
      // a resource address `type.name` (word-bounded) or a module ref `module.name`.
      const ref =
        other.kind === "module"
          ? new RegExp(`\\bmodule\\.${other.type}\\b`)
          : new RegExp(`\\b${other.type}\\.${other.address.split(".")[1]}\\b`);
      if (ref.test(b.body)) {
        const key = `${b.node.id}->${other.id}`;
        if (!edgeKeys.has(key)) {
          edgeKeys.add(key);
          edges.push({ from: b.node.id, to: other.id });
        }
      }
    }
  }

  return { nodes, edges, mermaid: toMermaid(nodes, edges) };
}

function nodeLabel(n: DiagramNode): string {
  if (n.kind === "module") return `module.${n.type}`;
  return n.address;
}

function toMermaid(nodes: DiagramNode[], edges: DiagramEdge[]): string {
  const lines: string[] = ["graph LR"];
  for (const n of nodes) {
    // [] resource · [( )] data · [[ ]] module — distinct shapes per kind.
    const label = nodeLabel(n).replace(/"/g, "'");
    const shape =
      n.kind === "module"
        ? `[["${label}"]]`
        : n.kind === "data"
          ? `[("${label}")]`
          : `["${label}"]`;
    lines.push(`  ${n.id}${shape}`);
  }
  for (const e of edges) lines.push(`  ${e.from} --> ${e.to}`);
  return lines.join("\n");
}

export const DEFAULT_DIAGRAM_PATH = "diagrams/terraform.md";

export const TerraformDiagramParams = type({
  "output_path?": type.string.describe(
    "where to write the Mermaid diagram as a markdown file (default: ./diagrams/terraform.md). Omit to only return the mermaid in the result. GitHub renders the ```mermaid block inline in a PR.",
  ),
});

export function TerraformDiagramTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_diagram",
    description:
      "Instant HCL → architecture DIAGRAM (the Preview wedge). Parses the workspace's resource/data/module " +
      "declarations + the address references between them and returns a deterministic Mermaid `graph` (and, " +
      "when `output_path` is given, writes it as a markdown file GitHub renders inline). Structural only — it " +
      "reads what the code DECLARES, never runs Terraform or touches cloud. Use it to show what a change builds, " +
      "or attach a diagram to a generated PR.",
    parameters: TerraformDiagramParams,
    execute: execute(async ({ output_path }) => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      const files = walkTfFiles(cwd).map((rel) => {
        try {
          return { path: rel, content: readFileSync(join(cwd, rel), "utf-8") };
        } catch {
          return { path: rel, content: "" };
        }
      });
      const diagram = buildResourceDiagram(files);

      let written: string | undefined;
      if (output_path) {
        const target = resolveWithinCwd(cwd, output_path);
        writeFileSync(
          target,
          `# Terraform architecture\n\n\`\`\`mermaid\n${diagram.mermaid}\n\`\`\`\n`,
        );
        written = target;
      }
      log.info(
        `» terraform_diagram: ${diagram.nodes.length} node(s), ${diagram.edges.length} edge(s)${written ? ` → ${written}` : ""}`,
      );
      return toolOk({
        nodes: diagram.nodes.length,
        edges: diagram.edges.length,
        mermaid: diagram.mermaid,
        ...(written ? { output_path: written } : {}),
      });
    }),
  });
}
