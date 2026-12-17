import { expect, it } from 'vitest';
import { fileIdFor, previewBytes, previewPatch } from './pull-file.js';
import type { PullInfo } from './types.js';

const pull: PullInfo = {
  number: 15, headRef: 'work', baseRef: 'main', headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), headRepoId: '7',
  state: 'open', url: 'https://github.com/org/repo/pull/15', draft: true, merged: false, authorLogin: null,
};

it('binds renamed paths and both immutable revisions into each file id', () => {
  const row = { path: 'new', previousPath: 'old' };
  const id = fileIdFor(pull, row);
  expect(id).not.toBe(fileIdFor(pull, { ...row, previousPath: null }));
  expect(id).not.toBe(fileIdFor({ ...pull, baseSha: 'c'.repeat(40) }, row));
  expect(id).not.toBe(fileIdFor({ ...pull, headSha: 'c'.repeat(40) }, row));
});

it('bounds provider patches and source in bytes without mistaking binary for empty text', () => {
  const max = 'é'.repeat(131072);
  expect(previewBytes(Buffer.from(max)).state).toBe('text');
  expect(previewBytes(Buffer.from(max + 'a'))).toEqual({ state: 'too_large' });
  expect(previewBytes(Buffer.from([0]))).toEqual({ state: 'binary' });
  expect(previewBytes(Buffer.from([0xc3, 0x28]))).toEqual({ state: 'binary' });
  expect(previewPatch(max + 'a')).toEqual({ state: 'too_large' });
  expect(previewPatch()).toEqual({ state: 'unavailable' });
});
