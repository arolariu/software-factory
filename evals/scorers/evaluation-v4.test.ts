import { hash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { answerRank, macro, metrics } from './spans.js';
import manifest from '../datasets/historical/v4/inputs/manifest.test.json' with { type: 'json' };
import comparison from '../datasets/historical/v4/results.test.json' with { type: 'json' };

it('weights each repository once and scores absent answers as zero', () => {
  expect(macro([[1, 1, 1], [0]])).toEqual({ mrr: 0.5, recall8: 0.5 });
  expect(metrics([2, 0, 9]).mrr).toBe(1 / 6);
  expect(metrics([1, 3, 8, 9, 0])).toEqual({ first: 1, top3: 2, top8: 3, mrr: (1 + 1 / 3 + 1 / 8) / 5 });
});

it('credits only the first exact section, not its neighbor, a copy or a mismatched byte range', () => {
  const gold = { path: 'a.md', kind: 'section', start: 6, end: 12, text: '# B\né' } as const;
  const adjacent = { ...gold, start: 0, end: 6, text: '# A\nbb' };
  expect(answerRank([adjacent], gold)).toBe(0);
  expect(answerRank([adjacent, { ...gold, path: 'b.md' }, { ...gold, start: 5 }, gold, gold], gold)).toBe(4);
  expect(answerRank([{ ...gold, end: 11 }, { ...gold, kind: 'declaration' }], gold)).toBe(0);
});

it('requires the complete resolved declaration, not just the identifier', () => {
  const gold = { path: 'a.ts', kind: 'declaration', start: 9, end: 10, text: 'f()' } as const;
  expect(answerRank([{ ...gold, text: 'f(x: string)' }, gold], gold)).toBe(2);
});

it('preserves original fixture hashes when moved', () => {
  const digest = (name: string) => hash('sha256', readFileSync(new URL(`../datasets/historical/${name}.test.json`, import.meta.url)));
  expect(digest('v3')).toBe('e138e58ef8661c1524d0cfb2c0759c4e4584adce4c84764f93d30de4b915a935');
  expect(digest('v4/results')).toBe('bbd57f0e7b7bf0d64a9f4e9875291563a27e4c765432ec408d733000b02597c3');
  expect(digest('v4/inputs/manifest')).toBe('486161e4271f95516a9324818d828b8c29a194592652e556d83bc80b26fd059e');
  expect(comparison.inputDigest).toBe(digest('v4/inputs/manifest'));
  for (const [split, pin] of Object.entries(manifest)) expect(digest(`v4/inputs/${split}`), split).toBe(pin);
});

it('binds both original readers to the same frozen inputs and offline model', () => {
  expect(comparison.readers[212].commit).toBe('3350e47ed31a0d09082dbcf3c73e253f2aad99c8');
  expect(comparison.readers[213].commit).toBe('a28a7d436e422b229569e3ce31c17bd1872df6fb');
  expect(comparison.model.modelRevision).toBe('ea104dacec62c0de699686887e3f920caeb4f3e3');
  expect(Object.keys(comparison.model.assets)).toHaveLength(6);
  for (const { checks } of Object.values(comparison.readers)) {
    expect(checks.repositories).toBe(11);
    expect(checks.hits).toBeGreaterThan(0);
    expect(checks.verifiedResolutions).toBe(checks.hits);
  }
});

it('reconciles independent macro scores to their families, apart from development and controls', () => {
  for (const { development, english, multilingual } of Object.values(comparison.readers)) {
    expect(development.queries).toBe(5);
    expect(english).toMatchObject({ queries: 36, prose: { queries: 18 }, code: { queries: 18 } });
    expect(multilingual).toMatchObject({ queries: 90, cross: { queries: 60 }, same: { queries: 30 } });
    expect(Object.keys(multilingual.directions)).toHaveLength(9);
    for (const cell of Object.values(multilingual.directions)) expect(cell.queries).toBe(10);
    for (const suite of [english, multilingual]) {
      const families = Object.values(suite.families);
      expect(suite.queries).toBe(families.reduce((n, family) => n + family.queries, 0));
      const mrr = families.reduce((n, family) => n + family.macro.mrr, 0);
      const recall = families.reduce((n, family) => n + family.top8 / family.queries, 0);
      expect(suite.macro.mrr).toBeCloseTo(mrr / families.length, 12);
      expect(suite.macro.recall8).toBeCloseTo(recall / families.length, 12);
    }
  }
});

it('separates blocked evidence, abstentions and unavailable support labels from answer ranks', () => {
  const { 212: original, 213: ranked } = comparison.readers;
  for (const { controls } of [original, ranked]) {
    expect(controls.absent).toMatchObject({ queries: 4, abstained: 4 });
    expect(controls.forbidden).toEqual({ queries: 2, blocked: 2 });
    for (const action of [controls.stale, controls.denied, controls.excluded]) {
      expect(action).toEqual({ searchBlocked: true, resolveBlocked: true });
    }
  }
  expect(original.controls.partial).toEqual({ queries: 3, answeredPart: 0, direct: null, related: null });
  expect(ranked.controls.partial).toEqual({ queries: 3, answeredPart: 3, direct: 0, related: 3 });
  expect(original.controls.copy).toEqual({ returned: 2, afterExclusion: 1 });
  expect(ranked.controls.copy).toEqual({ returned: 1, afterExclusion: 0 });
});
