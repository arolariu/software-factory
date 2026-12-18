import { diffArrays } from 'diff';
import {
  DEFAULT_DIFF_CONTEXT_LINES,
  DEFAULT_DIFF_MAX_CHARS,
  DEFAULT_DIFF_MAX_LINES,
  DIFF_HUNK_SEPARATOR,
  DIFF_TRUNCATION_SUFFIX,
} from './constants.js';

/** Single line entry produced by {@link lineDiff}. */
export interface DiffLine {
  /** Edit operation classification relative to `before` and `after`. */
  kind: 'same' | 'added' | 'removed';
  /** Line text without trailing CR/LF characters. */
  text: string;
}

/** Bounding options for {@link formatLineDiff}. */
export interface FormatLineDiffOptions {
  /** Maximum lines permitted on either input before bailing out with `null` (default `2000`). */
  maxLines?: number;
  /** Maximum characters emitted in the formatted diff before appending truncation marker (default `65536`). */
  maxChars?: number;
  /** Number of unchanged context lines preserved around each modified line (default `3`). */
  contextLines?: number;
}

function linesOf(text: string): string[] {
  const lines = text.split(/\r?\n/);
  return lines.at(-1) === '' ? lines.slice(0, -1) : lines;
}

/**
 * Compares lines after normalizing CRLF and LF endings. Returns `null` above the per-side limit.
 */
export function lineDiff(
  before: string,
  after: string,
  maxLines = DEFAULT_DIFF_MAX_LINES,
): DiffLine[] | null {
  const old = linesOf(before);
  const next = linesOf(after);
  if (old.length > maxLines || next.length > maxLines) return null;
  // A shared header or footer can hide a complete rewrite. When the middle has
  // no possible match, avoid searching the entire edit graph for one.
  const shorter = Math.min(old.length, next.length);
  let start = 0;
  let tail = 0;
  while (start < shorter && old[start] === next[start]) start++;
  while (start + tail < shorter && old.at(-1 - tail) === next.at(-1 - tail)) tail++;
  if (start + tail < shorter) {
    const removed = old.slice(start, old.length - tail);
    const added = next.slice(start, next.length - tail);
    const originals = new Set(removed);
    if (!added.some((line) => originals.has(line))) {
      const same = (text: string): DiffLine => ({ kind: 'same', text });
      return [
        ...old.slice(0, start).map(same),
        ...removed.map((text): DiffLine => ({ kind: 'removed', text })),
        ...added.map((text): DiffLine => ({ kind: 'added', text })),
        ...old.slice(old.length - tail).map(same),
      ];
    }
  }
  return diffArrays(old, next).flatMap(({ added, removed, value }) => {
    const kind: DiffLine['kind'] = removed ? 'removed' : added ? 'added' : 'same';
    return value.map((text) => ({ kind, text }));
  });
}

const prefixOf = (kind: DiffLine['kind']): string => (kind === 'added' ? '+' : kind === 'removed' ? '-' : ' ');

/**
 * Formats a compact unified-style diff with bounded surrounding context and character truncation.
 * Returns `''` when inputs are line-identical, or `null` when either input exceeds `options.maxLines`.
 */
export function formatLineDiff(
  before: string,
  after: string,
  options: FormatLineDiffOptions = {},
): string | null {
  const {
    maxLines = DEFAULT_DIFF_MAX_LINES,
    maxChars = DEFAULT_DIFF_MAX_CHARS,
    contextLines = DEFAULT_DIFF_CONTEXT_LINES,
  } = options;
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
        out.push(DIFF_HUNK_SEPARATOR);
        skipping = true;
      }
      continue;
    }
    skipping = false;
    const line = diff[i]!;
    out.push(`${prefixOf(line.kind)}${line.text}`);
  }
  if (out.at(-1) === DIFF_HUNK_SEPARATOR) out.pop();

  const joined = out.join('\n');
  if (joined.length <= maxChars) return joined;
  if (maxChars <= DIFF_TRUNCATION_SUFFIX.length) return joined.slice(0, maxChars);
  return `${joined.slice(0, maxChars - DIFF_TRUNCATION_SUFFIX.length)}${DIFF_TRUNCATION_SUFFIX}`;
}
