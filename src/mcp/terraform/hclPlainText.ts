// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Names in HCL that are not written as they are read. Terraform decodes the escapes in a
 * block label and in an object key, so `data "terraform_remote\u005fstate"` declares a
 * `terraform_remote_state` data source. The parser here returns the text as written, and a
 * check that compares it with a name would miss the block. No honest configuration needs an
 * escape in a name, so callers refuse one, or treat the block as unread, instead of
 * decoding it.
 */

import { skipNonCode } from "#app/scan/index";

/** Terraform skips a byte order mark at the start of a file; a header behind one is not found. */
export const withoutByteOrderMark = (text: string): string => text.replace(/^\uFEFF/, "");

/** text with no escape (`\n`, `\u0041`) and no template sequence (`${`, `%{` or their escapes). */
export const plainText = (s: string): boolean => !/[\\]|\$\{|%\{/.test(s);

/**
 * Does a block at any depth of `code` have a label that is not plain text? `code` is HCL with
 * its comments blanked. A quoted string with nothing but further labels before a `{` occurs only
 * in a block header, so no expression is mistaken for one.
 */
export function hasEncodedLabel(code: string): boolean {
  let encoded = false;
  for (let i = 0; i < code.length; i++) {
    const span = skipNonCode(code, i);
    if (span) {
      if (code[i] !== '"') encoded = false;
      else if (!plainText(code.slice(i + 1, span.end))) encoded = true;
      i = span.end;
    } else if (encoded) {
      const c = code[i] as string;
      if (c === "{") return true;
      encoded = /[\w \t-]/.test(c);
    }
  }
  return false;
}

/** is there a character outside ASCII in `code`, strings and comments left out? HCL allows one in a name. */
export function hasNonAsciiName(code: string): boolean {
  for (let i = 0; i < code.length; i++) {
    const span = skipNonCode(code, i);
    if (span) i = span.end;
    else if (code.charCodeAt(i) > 127) return true;
  }
  return false;
}

/**
 * Does a block comment that spans lines stand between two pieces of code? Terraform reads
 * `required_providers /*⏎*\/ {` as one line; a reader that goes line by line sees two and
 * misses the block. No honest configuration is written that way. `code` is `text` with its
 * comments blanked.
 */
export function hasJoiningComment(text: string, code: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const span = skipNonCode(text, i);
    if (!span) continue;
    if (text.startsWith("/*", i) && text.slice(i, span.end).includes("\n")) {
      const nl = code.indexOf("\n", span.end);
      const before = code.slice(code.lastIndexOf("\n", i) + 1, i);
      const after = code.slice(span.end + 1, nl === -1 ? code.length : nl);
      if (before.trim() !== "" && after.trim() !== "") return true;
    }
    i = span.end;
  }
  return false;
}

/**
 * The `key = value` fields of an object constructor written as `{ a = "x", b = "y" }`
 * (commas or newlines between them), keys bare or quoted. undefined when it is not an
 * object, an entry does not parse, a key is not plain text, or a key repeats: the caller
 * treats that as unreadable.
 */
export function objectFields(value: string): Map<string, string> | undefined {
  const v = value.trim();
  if (!v.startsWith("{") || !v.endsWith("}")) return undefined;
  const inner = v.slice(1, -1);
  const parts: string[] = [];
  let depth = 0;
  let last = 0;
  for (let i = 0; i < inner.length; i++) {
    const span = skipNonCode(inner, i);
    if (span) {
      i = span.end;
      continue;
    }
    const c = inner[i] as string;
    if (c === "{" || c === "[" || c === "(") depth++;
    else if (c === "}" || c === "]" || c === ")") {
      // the first brace closes before the last: `{ … } != null ? x : { … }` is not one object
      if (--depth < 0) return undefined;
    } else if ((c === "," || c === "\n") && depth === 0) {
      parts.push(inner.slice(last, i));
      last = i + 1;
    }
  }
  parts.push(inner.slice(last));
  const out = new Map<string, string>();
  for (const part of parts) {
    const t = part.trim();
    if (t === "") continue;
    const m = /^("(?:[^"\\]|\\.)*"|[A-Za-z_][\w-]*)\s*[=:]\s*([\s\S]+)$/.exec(t);
    if (!m) return undefined;
    const key = (m[1] as string).startsWith('"') ? (m[1] as string).slice(1, -1) : (m[1] as string);
    if (!plainText(key) || out.has(key)) return undefined;
    out.set(key, (m[2] as string).trim());
  }
  return out;
}
