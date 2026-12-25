/**
 * The sources a scan did not read in full, as the Cloud report states them (`run.incomplete_sources`):
 * the Cloud keeps the stored findings of these, because their absence from the report fixes nothing.
 */
import {
  type Concern,
  initFailures,
  type LanguageScope,
  type ScannerOutcome,
  SEVERITY_RANK,
  unverifiableSources,
} from "#app/scan/index";

/** Languages checkov reads and trivy does not. */
const CHECKOV_ONLY = new Set(["ansible", "bicep", "kustomize", "serverless"]);

export function incompleteSources(scan: {
  outcomes: ScannerOutcome[];
  cwd: string;
  /** the severity floor of the reported set */
  minRank: number;
  /** the scan kept only part of the tree */
  scoped?: boolean;
  /** the IaC languages found in the tree, and the ones the scan covered */
  languages: LanguageScope;
  /** which of the scanners' findings the reported set keeps; all when left out */
  keeps?: (concern: Concern) => boolean;
}): string[] {
  // a scanner that did not run, a root it could not validate or a file it could not read
  const out = new Set<string>(unverifiableSources(scan.outcomes, initFailures(scan.cwd)).keys());
  for (const o of scan.outcomes) {
    // tflint is off until a repository turns it on: that is a choice, not a gap. One of the main
    // scanners turned off still is, or switching it off would read as fixing what it found.
    if (o.source === "tflint" && o.disabled) {
      out.delete(o.source);
      continue;
    }
    // the default floor, `low`, drops info findings on every run; only a stricter one cuts findings
    const cut =
      scan.minRank > SEVERITY_RANK.low &&
      o.concerns.some((c) => SEVERITY_RANK[c.severity] < scan.minRank);
    const dropped = scan.keeps !== undefined && !o.concerns.every(scan.keeps);
    if (scan.scoped || cut || dropped || o.partial?.length) out.add(o.source);
  }
  // a narrowed or cut-off language walk leaves the two multi-language scanners partly blind.
  // `pulumi` is read by no scanner, so leaving it out loses nothing.
  const { detected, scanned, unsupported, truncated } = scan.languages;
  const left = detected.filter(
    (l) => l !== "pulumi" && !scanned.includes(l) && !unsupported.some((u) => u.language === l),
  );
  if (truncated || left.length > 0) out.add("checkov");
  if (truncated || left.some((l) => !CHECKOV_ONLY.has(l))) out.add("trivy");
  return [...out].sort();
}
