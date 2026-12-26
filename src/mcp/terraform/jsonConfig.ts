/**
 * `*.tf.json` / `*.tofu.json` read through the HCL readers.
 *
 * Terraform loads a JSON configuration exactly as it loads HCL, but every reader here
 * (the destroy gate, the version guard) parses HCL. Rather than a second reader for each,
 * the parts those gates act on are rewritten as the HCL they stand for: `resource` blocks
 * with their `count` / `for_each`, `module` calls with their `source` / `version` /
 * `count` / `for_each` and `lifecycle { prevent_destroy }`, `moved` blocks and `terraform { required_providers }`. Everything
 * else is dropped; it is not what the gates decide on.
 *
 * Returns null for text that is not JSON, is not an object, or names something that cannot
 * be written back as a label: the caller treats a file it cannot read as one that may hold
 * anything, never as an empty one.
 */

const LABEL = /^[A-Za-z0-9_-]+$/;

type Json = unknown;

const isObject = (v: Json): v is Record<string, Json> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** JSON allows a block as one object or as a list of them (a repeated block). */
function asList(v: Json): Json[] {
  return Array.isArray(v) ? v : [v];
}

/** an attribute value as HCL on one line: `"${var.n}"` is the expression `var.n`. */
function expr(v: Json): string {
  if (typeof v === "string") {
    const inner = /^\$\{(.*)\}$/s.exec(v)?.[1];
    if (inner !== undefined && !inner.includes("${")) return inner.replace(/\s+/g, " ").trim();
  }
  return JSON.stringify(v) ?? "null";
}

function repetition(body: Record<string, Json>): string {
  const lines: string[] = [];
  if (body.count !== undefined) lines.push(`  count = ${expr(body.count)}`);
  if (body.for_each !== undefined) lines.push(`  for_each = ${expr(body.for_each)}`);
  return lines.join("\n");
}

/** the `lifecycle` arguments the state gates read; the others are dropped */
function guard(body: Record<string, Json>): string {
  const lines: string[] = [];
  for (const lifecycle of asList(body.lifecycle ?? [])) {
    if (!isObject(lifecycle)) continue;
    for (const argument of ["prevent_destroy", "ignore_changes"]) {
      const value = lifecycle[argument];
      if (value !== undefined) lines.push(`    ${argument} = ${expr(value)}`);
    }
  }
  return lines.length > 0 ? `  lifecycle {\n${lines.join("\n")}\n  }` : "";
}

export function tfJsonToHcl(text: string): string | null {
  let root: Json;
  try {
    root = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(root)) return null;
  const out: string[] = [];

  for (const group of asList(root.resource ?? [])) {
    if (!isObject(group)) return null;
    for (const [type, byName] of Object.entries(group)) {
      if (!LABEL.test(type) || !isObject(byName)) return null;
      for (const [name, bodies] of Object.entries(byName)) {
        if (!LABEL.test(name)) return null;
        for (const body of asList(bodies)) {
          if (!isObject(body)) return null;
          const lines = [repetition(body), guard(body)].filter(Boolean);
          out.push(`resource "${type}" "${name}" {\n${lines.join("\n")}\n}`);
        }
      }
    }
  }

  for (const group of asList(root.module ?? [])) {
    if (!isObject(group)) return null;
    for (const [name, bodies] of Object.entries(group)) {
      if (!LABEL.test(name)) return null;
      for (const body of asList(bodies)) {
        if (!isObject(body)) return null;
        const lines = [repetition(body)].filter(Boolean);
        if (typeof body.source === "string")
          lines.push(`  source = ${JSON.stringify(body.source)}`);
        if (typeof body.version === "string") {
          lines.push(`  version = ${JSON.stringify(body.version)}`);
        }
        out.push(`module "${name}" {\n${lines.join("\n")}\n}`);
      }
    }
  }

  for (const moved of asList(root.moved ?? [])) {
    if (!isObject(moved)) return null;
    if (typeof moved.from === "string" && typeof moved.to === "string") {
      out.push(`moved {\n  from = ${moved.from}\n  to = ${moved.to}\n}`);
    }
  }

  for (const block of asList(root.terraform ?? [])) {
    if (!isObject(block)) return null;
    for (const providers of asList(block.required_providers ?? [])) {
      if (!isObject(providers)) return null;
      const entries: string[] = [];
      for (const [name, req] of Object.entries(providers)) {
        if (!LABEL.test(name)) return null;
        const fields = typeof req === "string" ? { version: req } : req;
        if (!isObject(fields)) return null;
        const lines: string[] = [];
        if (typeof fields.source === "string") {
          lines.push(`      source = ${JSON.stringify(fields.source)}`);
        }
        if (typeof fields.version === "string") {
          lines.push(`      version = ${JSON.stringify(fields.version)}`);
        }
        entries.push(`    ${name} = {\n${lines.join("\n")}\n    }`);
      }
      out.push(`terraform {\n  required_providers {\n${entries.join("\n")}\n  }\n}`);
    }
  }
  return `${out.join("\n\n")}\n`;
}

/** is this path a Terraform / OpenTofu JSON configuration file? */
export function isTfJsonPath(path: string): boolean {
  return path.endsWith(".tf.json") || path.endsWith(".tofu.json");
}
