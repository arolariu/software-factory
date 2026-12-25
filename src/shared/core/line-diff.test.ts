import { describe, expect, it } from 'vitest';
import { formatLineDiff, lineDiff } from './line-diff.js';

describe('line-diff', () => {
  it('diffs lines and gives up above the limit', () => {
    expect(lineDiff('a\nb', 'a\nc')).toEqual([
      { kind: 'same', text: 'a' },
      { kind: 'removed', text: 'b' },
      { kind: 'added', text: 'c' },
    ]);
    expect(lineDiff('x\n'.repeat(3), 'y', 2)).toBeNull();
    expect(lineDiff('y', 'x\n'.repeat(3), 2)).toBeNull();
  });

  it('handles empty strings and CRLF/LF line endings', () => {
    expect(lineDiff('', 'a\nb')).toEqual([
      { kind: 'added', text: 'a' },
      { kind: 'added', text: 'b' },
    ]);
    expect(lineDiff('a\r\nb\r\n', 'a\nc\n')).toEqual([
      { kind: 'same', text: 'a' },
      { kind: 'removed', text: 'b' },
      { kind: 'added', text: 'c' },
    ]);
    expect(lineDiff('', '')).toEqual([]);
  });

  it('preserves repeated and blank lines on both sides of a minimal edit', () => {
    const before = ['a', '', 'b', 'a'];
    const after = ['a', 'b', '', 'a'];
    const edits = lineDiff(before.join('\r\n'), after.join('\n'))!;
    expect(edits.filter((line) => line.kind !== 'added').map((line) => line.text)).toEqual(before);
    expect(edits.filter((line) => line.kind !== 'removed').map((line) => line.text)).toEqual(after);
    expect(edits.filter((line) => line.kind !== 'same')).toHaveLength(2);
    expect(formatLineDiff('a\nb\n', 'c\nd')).toBe('-a\n-b\n+c\n+d');
  });

  it('keeps a real final blank at the limit but refuses even identical oversized inputs', () => {
    const atLimit = 'a\n'.repeat(1999) + '\n';
    expect(lineDiff(atLimit, '')?.at(1999)).toEqual({ kind: 'removed', text: '' });
    const oversized = atLimit + '\n';
    expect(formatLineDiff(oversized, oversized)).toBeNull();
  });

  it('reports costly reorders as unavailable but still compares a full rewrite at the line limit', () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `line ${i}`);
    const before = lines.join('\n');
    expect(lineDiff(before, lines.map((line) => `new ${line}`).join('\n'))).toHaveLength(4000);
    expect(formatLineDiff(before, lines.toReversed().join('\n'), { maxChars: 40 })).toBeNull();
  });

  it('allows a 256-edit alignment but gives up at the next edit', () => {
    const lines = Array.from({ length: 129 }, (_, i) => String(i));
    const before = lines.join('\n');
    const reversed = lines.toReversed().join('\n');
    expect(lineDiff(before, reversed)?.filter((line) => line.kind !== 'same')).toHaveLength(256);
    expect(lineDiff(before, `${reversed}\nextra`)).toBeNull();
  });

  it('keeps matching delimiters exactly once around a completely replaced middle', () => {
    expect(formatLineDiff('---\r\nold\r\n---\r\n', '---\nnew\n\nmore\n---\n'))
      .toBe(' ---\n-old\n+new\n+\n+more\n ---');
    expect(formatLineDiff('a\nb\na', 'a')).toBe(' a\n-b\n-a');
  });

  it('aligns an interior blank without collapsing or reordering the surrounding rewrites', () => {
    expect(formatLineDiff('a\nb\n\nc\nd\n', 'a,b\n\nx\ny\nz\n'))
      .toBe('-a\n-b\n+a,b\n \n-c\n-d\n+x\n+y\n+z');
  });

  it('formats unified-style line diffs with bounded context and character caps', () => {
    expect(formatLineDiff('a\nb\nc\n', 'a\nb\nc\n')).toBe('');
    expect(formatLineDiff('a\nb\nc\n', 'a\nd\nc\n')).toBe(' a\n-b\n+d\n c');
    expect(formatLineDiff('', 'line1\nline2\n')).toBe('+line1\n+line2');
    expect(formatLineDiff('old1\nold2\n', '')).toBe('-old1\n-old2');

    // Includes bounded context around changes with separator between distant hunks
    const before = Array.from({ length: 12 }, (_, i) => `l${i + 1}`).join('\n');
    const after = before.replace('l2', 'L2').replace('l11', 'L11');
    const patch = formatLineDiff(before, after, { contextLines: 1 });
    expect(patch).toContain('-l2\n+L2');
    expect(patch).toContain('...');
    expect(patch).toContain('-l11\n+L11');
    expect(patch).not.toContain(' l6');

    // Enforces maxChars cap cleanly (both normal truncation and tiny cap <= suffix length)
    const capped = formatLineDiff('', 'abcdefghij\n'.repeat(20), { maxChars: 40 });
    expect(capped).not.toBeNull();
    expect(capped!.length).toBeLessThanOrEqual(40);
    expect(formatLineDiff('', 'abcdefghij\n', { maxChars: 5 })).toBe('+abcd');

    // Returns null when lineDiff exceeds maxLines
    expect(formatLineDiff('x\n'.repeat(5), 'y', { maxLines: 3 })).toBeNull();
  });
});
