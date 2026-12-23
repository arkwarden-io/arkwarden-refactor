// Validates a pull request's title + description. Run by .github/workflows/pr-validation.yml
// with PR_TITLE / PR_BODY in the env (never interpolated into the shell — avoids script
// injection from an untrusted PR title/body). Exits non-zero with an actionable message
// so the failing check tells the contributor exactly what to fix.

const title = (process.env.PR_TITLE ?? "").trim();
const body = process.env.PR_BODY ?? "";

const errors = [];

// Conventional Commits — the PR-title check buckets the squash-merge titles into
// the changelog sections at release time (feat/fix/perf/refactor/docs; everything
// else is dropped), so a non-conforming title silently vanishes from the release
// notes. The same subjects drive the version: release-please derives it from the commit type.
const CONVENTIONAL =
  /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([a-z0-9 ,_./-]+\))?: .+/i;
// `!` marks a breaking change, which would move the version by more than a patch. No change is
// released that way: a change of behaviour is described in the release and upgrade notes.
if (/^[a-z]+(\([^)]*\))?!:/i.test(title)) {
  errors.push(
    `Title marks a breaking change with "!": "${title}". ` +
      `Drop the "!" and describe the change for the release and upgrade notes.`,
  );
} else if (!CONVENTIONAL.test(title)) {
  errors.push(
    `Title is not a Conventional Commit: "${title}". ` +
      `Use e.g. "fix(mcp): handle stale git lock" — the changelog generator depends on it. ` +
      `Allowed types: feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert.`,
  );
}

// Description must contain real prose — strip HTML comments (the template's hints)
// and markdown headings so an unfilled template counts as empty.
// Removal repeats until nothing changes, so a comment opener rebuilt by the removal of a
// nested one cannot survive; `--!>` also closes a comment in HTML.
let withoutComments = body;
for (let previous = ""; previous !== withoutComments; ) {
  previous = withoutComments;
  withoutComments = withoutComments.replace(/<!--[\s\S]*?--!?>/g, "");
}
const meaningful = withoutComments
  .replace(/^#{1,6}\s.*$/gm, "")
  .replace(/^\s*[-*]\s*\[[ xX]\].*$/gm, "")
  .trim();
if (meaningful.length < 15) {
  errors.push(
    "Description is empty. Fill in the “What & why” section of the PR template — " +
      "what the change does and why (link the issue with “Fixes #123”).",
  );
}

if (errors.length > 0) {
  console.error(`✗ PR validation failed:\n${errors.map((e) => `  • ${e}`).join("\n")}`);
  process.exit(1);
}
console.log("✓ PR title and description look good.");
