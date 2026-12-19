import { expect, it } from 'vitest';
import { parseDiffLines } from './diff-lines.js';
import { hunks, matchesInFile, pageFor } from './file-position.js';

it('maps zero-based evidence lines at and across the 500-line boundary', () => {
  expect([499, 500, 800, 1000].map(pageFor)).toEqual([0, 1, 1, 2]);
});

it('matches literal non-overlapping occurrences across loaded lines and ignores unparsed hunk headers', () => {
  const lines = parseDiffLines(`@@ -1 +1 @@ first\n${' x\n'.repeat(799)}@@ -5 +5 @@ [x][x]\n@@ malformed`);
  expect(hunks(lines)).toEqual([0, 800]);
  expect(matchesInFile(lines, '[x]')).toEqual([{ index: 800, offset: 12 }, { index: 800, offset: 15 }]);
  expect(matchesInFile(lines, '')).toEqual([]);
  expect(matchesInFile(parseDiffLines('aaa'), 'aa')).toEqual([{ index: 0, offset: 0 }]);
});

it('interprets change markers only in context and keeps both source line numbers', () => {
  const lines = parseDiffLines('--- a/foo.ts\n+++ b/foo.ts\n@@ -10,2 +10,3 @@ function check()\n x\n----\n+---divider\n+++ b/file\n\\ No newline at end of file');
  expect(lines.map(({ kind, oldLine, newLine }) => [kind, oldLine, newLine])).toEqual([
    ['meta', null, null], ['meta', null, null], ['hunk', null, null],
    ['ctx', 10, 10], ['del', 11, null], ['add', null, 11], ['add', null, 12], ['meta', null, null],
  ]);
  expect(lines[2]?.hunkContext).toBe('function check()');
});

it('never shows line zero and restarts the gutters for every hunk', () => {
  const lines = parseDiffLines('@@ -0,0 +1,2 @@\n+first\n+second\n@@ -7 +0,0 @@\n-removed');
  expect(lines[1]).toMatchObject({ oldLine: null, newLine: 1 });
  expect(lines[2]).toMatchObject({ oldLine: null, newLine: 2 });
  expect(lines[4]).toMatchObject({ oldLine: 7, newLine: null });
  expect(parseDiffLines('@@ invalid\n+partial')[1]).toMatchObject({ kind: 'add', newLine: null });
  const short = parseDiffLines('@@ -5 +7 @@\n-before\n+after\n@@ -0 +0 @@\n unnumbered');
  expect(short[2]).toMatchObject({ newLine: 7, oldLine: null });
  expect(short[4]).toMatchObject({ oldLine: null, newLine: null });
});
