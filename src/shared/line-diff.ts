export interface DiffLine {
  kind: 'same' | 'added' | 'removed';
  text: string;
}

export interface FormatLineDiffOptions {
  maxLines?: number;
  maxChars?: number;
  contextLines?: number;
}

// Lines without their line breaks, so CRLF and LF lines compare equal. A final line break ends the last line rather than starting
// an empty one, and an empty text has no lines.
function linesOf(text: string): string[] {
  const lines = text.split(/\r?\n/);
  return lines.at(-1) === '' ? lines.slice(0, -1) : lines;
}

// A longest-common-subsequence diff over lines. Its table grows with the product of the two line counts, so a side longer than
// `maxLines` gives up with null.
export function lineDiff(before: string, after: string, maxLines = 2000): DiffLine[] | null {
  const old = linesOf(before);
  const next = linesOf(after);
  if (old.length > maxLines || next.length > maxLines) return null;
  const width = next.length + 1;
  // common[i * width + j] is the length of the longest common subsequence of old[i..] and next[j..].
  const common = new Uint32Array((old.length + 1) * width);
  for (let i = old.length - 1; i >= 0; i--) {
    for (let j = next.length - 1; j >= 0; j--) {
      common[i * width + j] = old[i] === next[j]
        ? common[(i + 1) * width + j + 1]! + 1
        : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
    }
  }
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < old.length || j < next.length) {
    if (i < old.length && j < next.length && old[i] === next[j]) {
      lines.push({ kind: 'same', text: old[i++]! });
      j++;
    } else if (j === next.length || (i < old.length && common[(i + 1) * width + j]! >= common[i * width + j + 1]!)) {
      lines.push({ kind: 'removed', text: old[i++]! });
    } else {
      lines.push({ kind: 'added', text: next[j++]! });
    }
  }
  return lines;
}

const prefixOf = (kind: DiffLine['kind']): string => (kind === 'added' ? '+' : kind === 'removed' ? '-' : ' ');

export function formatLineDiff(
  before: string,
  after: string,
  options: FormatLineDiffOptions = {},
): string | null {
  const { maxLines = 2000, maxChars = 65_536, contextLines = 3 } = options;
  const diff = lineDiff(before, after, maxLines);
  if (diff === null) return null;
  const changedIndices: number[] = [];
  for (let i = 0; i < diff.length; i += 1) {
    if (diff[i]!.kind !== 'same') changedIndices.push(i);
  }
  if (changedIndices.length === 0) return '';

  const include = new Uint8Array(diff.length);
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(diff.length - 1, idx + contextLines);
    for (let k = start; k <= end; k += 1) include[k] = 1;
  }

  const out: string[] = [];
  let skipping = false;
  for (let i = 0; i < diff.length; i += 1) {
    if (!include[i]) {
      if (out.length > 0 && !skipping) {
        out.push('...');
        skipping = true;
      }
      continue;
    }
    skipping = false;
    const line = diff[i]!;
    out.push(`${prefixOf(line.kind)}${line.text}`);
  }
  if (out.at(-1) === '...') out.pop();

  const joined = out.join('\n');
  if (joined.length <= maxChars) return joined;
  const suffix = '\n... (truncated)';
  if (maxChars <= suffix.length) return joined.slice(0, maxChars);
  return `${joined.slice(0, maxChars - suffix.length)}${suffix}`;
}
