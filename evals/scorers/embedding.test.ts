import { expect, it } from 'vitest';
import { freeze, frozenControl, recipeFor, verify } from '../experiments/embedding.js';
import { checkedHistory, selected } from '../experiments/history.js';
import { assess, costsExceeded, scores, type Observation } from './embedding.js';
import { pool, verifyBytes } from '../runners/encoder.js';

function perfect() {
  return freeze().cases.map(({ direction, kind }) =>
    ({ direction, kind, rank: 1, sectionRank: 1, zeroOverlap: true }));
}
const probes = [1, 1, 1, 1, 1, 1];
const baseline = { english: 1, cross: 0.2 };

it('fails one bad direction even when macro recall is high', () => {
  const cases = perfect();
  expect(assess(scores(cases, probes), baseline)).toEqual([]);
  for (const item of cases.filter(row => row.direction === 'fr-zh')) item.rank = 4;
  const result = scores(cases, probes);
  expect(result.overall.top8).toBe(81);
  expect(assess(result, baseline)).toContain('fr-zh');
});

it('fails a changed dataset fingerprint', () => {
  const { limits, ...data } = freeze();
  expect(() => verify({ ...data, cases: data.cases.slice(1) }, limits)).toThrow(/dataset fingerprint/);
});

it('rejects a changed limits.md byte even when the ranked dataset is unchanged', () => {
  const { limits, ...data } = freeze();
  expect(() => verify(data, `${limits}\n`)).toThrow(/resource fixture/);
});

it('binds qualification to the original control rather than a reranked baseline', () => {
  const result = scores(perfect(), probes);
  expect(assess({ ...result, english: 0.8, cross: 0.35 }, frozenControl()))
    .toEqual(['english-regression', 'cross-gain']);
});

it('rejects a corrupt pin even at the expected length', () => {
  const bytes = Buffer.from('abc');
  const pin = { bytes: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' };
  verifyBytes(bytes, pin);
  expect(() => verifyBytes(Buffer.from('abd'), pin)).toThrow();
});

it('does not promote a load failure or silently change a verified recipe', () => {
  expect(selected()).not.toContain('arctic');
  const changed = structuredClone(recipeFor('granite311'));
  changed.files[changed.graph]!.sha256 = '0'.repeat(64);
  expect(() => checkedHistory('granite311', changed)).toThrow(/recipe/);
});

it('cuts reciprocal rank off at eight and guards kind, dilution, controls and deltas', () => {
  const cases: Observation[] = perfect();
  for (const item of cases) if (item.kind === 'section') item.rank = 9;
  const result = scores(cases, [1, 1, 1, 1, 1, 9]);
  expect(result.kinds.section.mrr).toBe(0);
  expect(assess(result, { english: 1, cross: 1 })).toEqual(expect.arrayContaining([
    'section', 'section-dilution', 'permanent', 'english-regression', 'cross-gain',
  ]));
});

it('checks every target mean and rejects non-finite measurements', () => {
  const within = { assets: 100, peakKiB: 1280 * 1024, coldMs: 10000, fileMs: 150, queryMs: 120,
    targetMs: { 'en-en': 225 }, shard: 2, index: 3, retained: 4 };
  expect(costsExceeded(within)).toEqual([]);
  expect(costsExceeded({ ...within, targetMs: { 'en-en': 1, 'fr-en': 225.01 }, queryMs: NaN }))
    .toEqual(expect.arrayContaining(['target:fr-en', 'queryMs']));
});

it('masks padding, projects before normalization, and never accepts bad shapes or zero vectors', () => {
  const values = new Float32Array([6, 0, 8, 0, 8, 0, 999, 999, 999]);
  const shape = [1, 3, 3];
  const mask = [[1, 1, 0]];
  const [vector] = pool(values, shape, mask, 'mean', 2);
  expect(vector).toEqual(new Float32Array([0.6, 0.8]));
  expect(pool(values, shape, mask, 'cls', 2)[0]).toEqual(new Float32Array([1, 0]));
  expect(() => pool(values, [1, 2, 3], mask, 'mean', 2)).toThrow();
  expect(() => pool(values.fill(0), shape, mask, 'cls', 2)).toThrow();
});
