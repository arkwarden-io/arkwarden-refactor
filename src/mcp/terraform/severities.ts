/**
 * The severity levels, most severe first. The one list: the schemas of the tools, the
 * `severity_threshold` input and the remediation command read it from here (`types.ts` has it
 * too, under the same names), and the Cloud pins it byte for byte (report-severity.json), so a
 * level is added in this line and nowhere else.
 *
 * Its own file, with no imports, because the input parsers that need the list are in the
 * token-free part of the engine, which must not load the tool framework `types.ts` does.
 */
export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];
