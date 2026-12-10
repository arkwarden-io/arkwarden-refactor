/**
 * The hidden marker every inline comment of a customer-PR review carries.
 *
 * A later run reads it back: the re-review resolves the thread of a finding the
 * PR no longer introduces, and `@arkwarden apply` commits only suggestions a
 * re-scan proved. The marker is what makes the engine's own comments
 * recognisable at all when it posts with the workflow token, as
 * `github-actions[bot]` — a login every workflow in the repo shares.
 *
 * Trust: a marker is honoured only on a comment a Bot account wrote. A person
 * who pastes one into their own comment gains nothing; another bot able to post
 * review comments already holds write access to the repository.
 *
 * The engine appends its marker (and its suggestion block) AFTER whatever text
 * the reviewer model wrote, so a reader takes the LAST of each, and text the
 * model supplies goes through `neutralizeEngineSyntax` before it is posted.
 */
import { PRODUCT_SLUG } from "#app/brand";
import { isArkwarden } from "#app/utils/config/payload";

export type CommentMarker =
  | { kind: "finding"; key: string; proven: boolean }
  | { kind: "judgement" }
  /** a reply re-proving its thread's suggestion on a later head, at the
   *  thread's current lines — what lets the apply command take it there */
  | { kind: "reproof"; head: string; startLine: number; line: number };

const PREFIX = `${PRODUCT_SLUG}:`;
const MARKER = new RegExp(`<!-- ${PREFIX}(finding|judgement|reproof)((?: [a-z]+=[^\\s]*)*) -->`);

// `-` is encoded too: `--` inside an HTML comment is not allowed to appear.
const enc = (s: string): string => encodeURIComponent(s).replace(/-/g, "%2D");

export function renderCommentMarker(marker: CommentMarker): string {
  if (marker.kind === "judgement") return `<!-- ${PREFIX}judgement -->`;
  if (marker.kind === "reproof") {
    return `<!-- ${PREFIX}reproof head=${enc(marker.head)} start=${marker.startLine} line=${marker.line} -->`;
  }
  return `<!-- ${PREFIX}finding key=${enc(marker.key)}${marker.proven ? " proven=1" : ""} -->`;
}

export function parseCommentMarker(body: string | null | undefined): CommentMarker | null {
  const all = body ? [...body.matchAll(new RegExp(MARKER.source, "g"))] : [];
  const m = all[all.length - 1];
  if (!m) return null;
  if (m[1] === "judgement") return { kind: "judgement" };
  const fields = new Map(
    (m[2] ?? "")
      .trim()
      .split(" ")
      .filter(Boolean)
      .map((pair) => {
        const eq = pair.indexOf("=");
        return [pair.slice(0, eq), pair.slice(eq + 1)] as const;
      }),
  );
  if (m[1] === "reproof") {
    const head = fields.get("head");
    const startLine = Number(fields.get("start"));
    const line = Number(fields.get("line"));
    const valid = (n: number) => Number.isInteger(n) && n > 0;
    if (!head || !/^[0-9a-f]{7,64}$/.test(head) || !valid(startLine) || !valid(line)) return null;
    if (startLine > line) return null;
    return { kind: "reproof", head, startLine, line };
  }
  const raw = fields.get("key");
  if (!raw) return null;
  try {
    return { kind: "finding", key: decodeURIComponent(raw), proven: fields.get("proven") === "1" };
  } catch {
    return null;
  }
}

/**
 * The key of every finding marker in `body`. A review BODY carries one per
 * comment the comment limit folded into it, where a comment carries one.
 */
export function findingKeysIn(body: string): string[] {
  return [...body.matchAll(new RegExp(MARKER.source, "g"))].flatMap((m) => {
    const marker = parseCommentMarker(m[0]);
    return marker?.kind === "finding" ? [marker.key] : [];
  });
}

/** `body` without the engine's markers, and the markers it held, in order. */
export function splitMarkers(body: string): { text: string; markers: string[] } {
  const all = new RegExp(MARKER.source, "g");
  return {
    text: body.replace(all, "").trimEnd(),
    markers: [...body.matchAll(all)].map((m) => m[0]),
  };
}

const SUGGESTION_OPEN = "```suggestion";
const SUGGESTION = /```suggestion\r?\n([\s\S]*?)```/y;

/**
 * The text of a comment's LAST `suggestion` block, without its closing newline —
 * the engine's own, which it appends after the reviewer's text.
 */
export function suggestionText(body: string): string | undefined {
  const at = body.lastIndexOf(SUGGESTION_OPEN);
  if (at < 0) return undefined;
  SUGGESTION.lastIndex = at;
  const m = SUGGESTION.exec(body);
  return m ? (m[1] ?? "").replace(/\r?\n$/, "") : undefined;
}

/** `text` with every `<!-- arkwarden:… -->` comment shown as visible text instead. */
export function neutralizeEngineMarkers(text: string): string {
  return text.replace(new RegExp(`<!--(\\s*${PREFIX})`, "gi"), "&lt;!--$1");
}

/**
 * Text the reviewer model wrote in an inline review comment, made unable to pass
 * for the engine's: its markers are shown as text, and a `suggestion` fence
 * becomes a plain `text` one. Only the engine's own marker and suggestion block
 * are meant to be read back, and `proven` is its claim alone.
 */
export function neutralizeEngineSyntax(text: string): string {
  return neutralizeEngineMarkers(text).replace(/(`{3,}|~{3,})[ \t]*suggestion/gi, "$1text");
}

/** The identity the workflow token (`GITHUB_TOKEN`) posts as. */
const WORKFLOW_TOKEN_BOT = "github-actions";

/**
 * Whether an account is one the engine posts as: the ArkWarden app, or the workflow-token bot.
 * A Bot account only (a person can hold the bare names), and it says nothing about what the
 * account wrote: text that must be the engine's own also carries its marker.
 */
export function isEngineBot(
  author:
    | { login?: string | null | undefined; type?: string | null | undefined }
    | null
    | undefined,
): boolean {
  if (author?.type !== "Bot") return false;
  return isArkwarden(author.login) || author.login?.replace("[bot]", "") === WORKFLOW_TOKEN_BOT;
}

/**
 * A review comment the engine wrote: by the ArkWarden app, or by the
 * workflow-token bot when it carries the marker. Another installed bot that
 * repeats user text with the marker in it is not ours, so a "proven" suggestion
 * it plants cannot be applied.
 */
export function isOwnReviewComment(
  author:
    | { login?: string | null | undefined; type?: string | null | undefined }
    | null
    | undefined,
  body: string | null | undefined,
): boolean {
  // a Bot account only: the bare names `arkwarden` / `arkwardendev` are valid
  // USER logins too, and a person's comment is never the engine's
  if (author?.type !== "Bot") return false;
  if (isArkwarden(author.login)) return true;
  return (
    author.login?.replace("[bot]", "") === WORKFLOW_TOKEN_BOT && parseCommentMarker(body) !== null
  );
}
