/**
 * Flatten text into one markdown table cell: escape pipes (an unescaped `|`
 * starts a new column and shears the row) and fold newlines, which would end the
 * row, into single spaces.
 */
export function tableCell(text: string): string {
  return text
    .replaceAll("|", "\\|")
    .replaceAll(/\s*\n\s*/g, " ")
    .trim();
}
