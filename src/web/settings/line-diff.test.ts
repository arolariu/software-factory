import { expect, it } from 'vitest';
import { lineDiff } from './line-diff.js';

it('diffs lines and gives up above the limit', () => {
  expect(lineDiff('a\nb', 'a\nc')).toEqual([{ kind: 'same', text: 'a' }, { kind: 'removed', text: 'b' }, { kind: 'added', text: 'c' }]);
  expect(lineDiff('x\n'.repeat(3), 'y', 2)).toBeNull();
  expect(lineDiff('y', 'x\n'.repeat(3), 2)).toBeNull();
});

it('keeps the longest common run of lines and reports changes at either end', () => {
  expect(lineDiff('a\nb\nc', 'z\na\nc\nd')).toEqual([
    { kind: 'added', text: 'z' },
    { kind: 'same', text: 'a' },
    { kind: 'removed', text: 'b' },
    { kind: 'same', text: 'c' },
    { kind: 'added', text: 'd' },
  ]);
  expect(lineDiff('a\nb', 'a')).toEqual([{ kind: 'same', text: 'a' }, { kind: 'removed', text: 'b' }]);
});

it('treats an empty text as having no lines', () => {
  expect(lineDiff('', 'a\nb')).toEqual([{ kind: 'added', text: 'a' }, { kind: 'added', text: 'b' }]);
  expect(lineDiff('a', '')).toEqual([{ kind: 'removed', text: 'a' }]);
  expect(lineDiff('', '')).toEqual([]);
});

it('compares lines without their line endings', () => {
  expect(lineDiff('a\r\nb\r\n', 'a\nc\n')).toEqual([{ kind: 'same', text: 'a' }, { kind: 'removed', text: 'b' }, { kind: 'added', text: 'c' }]);
  expect(lineDiff('a\r\nb', 'a\nb\n')).toEqual([{ kind: 'same', text: 'a' }, { kind: 'same', text: 'b' }]);
});

it('does not count a final line break as an empty last line', () => {
  expect(lineDiff('a\n', 'a\nb\n')).toEqual([{ kind: 'same', text: 'a' }, { kind: 'added', text: 'b' }]);
  expect(lineDiff('a\n\n', 'a\n')).toEqual([{ kind: 'same', text: 'a' }, { kind: 'removed', text: '' }]);
});

it('compares up to 2000 lines on each side by default', () => {
  expect(lineDiff('x\n'.repeat(2000), '')).toHaveLength(2000);
  expect(lineDiff('x\n'.repeat(2001), '')).toBeNull();
  expect(lineDiff('', 'x\n'.repeat(2001))).toBeNull();
});
