import { expect, it } from 'vitest';
import { classifyMergeability } from './mergeability.js';

it.each([
  [{ mergeable: true, mergeableState: 'clean' }, 'clean'],
  [{ mergeable: true, mergeableState: 'blocked' }, 'clean'],
  [{ mergeable: true, mergeableState: 'unstable' }, 'clean'],
  [{ mergeable: false, mergeableState: 'dirty' }, 'conflicted'],
  [{ mergeable: null, mergeableState: 'dirty' }, 'conflicted'],
  [{ mergeable: false, mergeableState: 'unknown' }, 'conflicted'],
  [{ mergeable: null, mergeableState: 'unknown' }, 'indeterminate'],
  [{}, 'indeterminate'],
] as const)('classifies GitHub mergeability %o as %s', (pull, expected) => {
  expect(classifyMergeability(pull)).toBe(expected);
});
