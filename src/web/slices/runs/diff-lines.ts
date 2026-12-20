/** A provider patch may omit the file header or end mid-hunk. */
export type DiffLineKind = 'meta' | 'hunk' | 'add' | 'del' | 'ctx';
export interface ParsedDiffLine {
  kind: DiffLineKind;
  text: string;
  oldLine: number | null;
  newLine: number | null;
  hunkContext?: string;
}

/** Track both sides from hunk coordinates, never from patch or page offsets. */
export function parseDiffLines(patchText: string): ParsedDiffLine[] {
  let old = 0, next = 0, oldLeft = 0, nextLeft = 0;
  return patchText.split('\n').map((text): ParsedDiffLine => {
    const meta: ParsedDiffLine = { kind: 'meta', text, oldLine: null, newLine: null };
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(text);
    if (match) {
      old = Number(match[1]);
      next = Number(match[3]);
      oldLeft = Number(match[2] ?? 1);
      nextLeft = Number(match[4] ?? 1);
      return { ...meta, kind: 'hunk', hunkContext: match[5]!.trim() };
    }
    if (!oldLeft && !nextLeft && /^(?:---|\+\+\+) /.test(text)) return meta;
    if (!/^[ +\-]/.test(text)) return meta;
    const kind = text[0] === '+' ? 'add' : text[0] === '-' ? 'del' : 'ctx';
    const line: ParsedDiffLine = { ...meta, kind };
    if (kind !== 'add' && oldLeft > 0) {
      if (old > 0) line.oldLine = old++;
      oldLeft--;
    }
    if (kind !== 'del' && nextLeft > 0) {
      if (next > 0) line.newLine = next++;
      nextLeft--;
    }
    return line;
  });
}
