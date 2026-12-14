/**
 * Code-unit order, for every sort in the scanner code whose result reaches a file, a report, a
 * hash or a reader.
 *
 * Not `localeCompare`: without a locale it follows the collator of whatever machine runs the
 * scan (under et-EE `CKV_AZURE_1` sorts before `CKV_AWS_1`), so the same scan would write
 * different bytes on two machines. Even pinned to "en" it folds case and demotes punctuation,
 * which is not the byte order Terraform itself sorts file names in.
 */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
