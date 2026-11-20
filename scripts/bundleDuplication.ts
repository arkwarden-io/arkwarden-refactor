/**
 * Guard for the published bundle: no source module may be bundled into more than one
 * output file. The CLI, the library entry and the internal entry share most of their
 * module graph; built as separate bundles they each carried a full copy (13.8 MB twice
 * in a 7.5 MB tarball every action run downloads). `esbuild.config.js` builds them with
 * code splitting and runs this check against the build's metafile so a regression fails
 * the build instead of shipping.
 */

/** The part of esbuild's metafile this check reads. */
export interface BundleMetafile {
  outputs: Record<string, { inputs: Record<string, { bytesInOutput: number }> }>;
}

export interface DuplicatedInput {
  input: string;
  outputs: string[];
  /** Bytes the extra copies add, i.e. everything beyond the first copy. */
  extraBytes: number;
}

/** Duplicated bytes that are tolerated, e.g. a tiny helper that esbuild inlines per entry. */
export const DEFAULT_MAX_DUPLICATED_BYTES = 64 * 1024;

export function findDuplicatedInputs(metafile: BundleMetafile): DuplicatedInput[] {
  const copies = new Map<string, { outputs: string[]; bytes: number[] }>();
  for (const [output, { inputs }] of Object.entries(metafile.outputs)) {
    for (const [input, { bytesInOutput }] of Object.entries(inputs)) {
      if (bytesInOutput <= 0) continue;
      const entry = copies.get(input) ?? { outputs: [], bytes: [] };
      entry.outputs.push(output);
      entry.bytes.push(bytesInOutput);
      copies.set(input, entry);
    }
  }
  const duplicated: DuplicatedInput[] = [];
  for (const [input, { outputs, bytes }] of copies) {
    if (outputs.length < 2) continue;
    const extraBytes = bytes.reduce((sum, n) => sum + n, 0) - Math.max(...bytes);
    duplicated.push({ input, outputs, extraBytes });
  }
  return duplicated.sort((a, b) => b.extraBytes - a.extraBytes);
}

/** Throws when the duplicated inputs add up to more than `maxBytes`. */
export function assertNoDuplicatedBundle(
  metafile: BundleMetafile,
  maxBytes: number = DEFAULT_MAX_DUPLICATED_BYTES,
): void {
  const duplicated = findDuplicatedInputs(metafile);
  const total = duplicated.reduce((sum, d) => sum + d.extraBytes, 0);
  if (total <= maxBytes) return;
  const worst = duplicated
    .slice(0, 5)
    .map((d) => `  ${d.input} (+${d.extraBytes} B in ${d.outputs.join(", ")})`)
    .join("\n");
  throw new Error(
    `the bundle carries ${total} B of duplicated modules (limit ${maxBytes} B); ` +
      `the entries must share code through chunks:\n${worst}`,
  );
}
