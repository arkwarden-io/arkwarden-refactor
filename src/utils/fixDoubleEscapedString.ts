// LLMs sometimes double-escape JSON strings, producing literal \n \t \"
// instead of actual newline/tab/quote characters.
// detected when the string contains literal \n but no actual newlines.
//
// They also sometimes HTML-escape a whole markdown body, so a `> [!CAUTION]`
// callout or a `<!-- -->` comment renders as literal text. Detected when the
// string carries &lt;/&gt; but no raw < or > at all — a writer who typed raw
// markup anywhere meant any entity they wrote.
export function fixDoubleEscapedString(str: string): string {
  let out = str;
  if (!out.includes("\n") && out.includes("\\n")) {
    out = out.replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\"/g, '"');
  }
  if (/&(?:lt|gt);/.test(out) && !/[<>]/.test(out)) {
    out = out
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&");
  }
  return out;
}
