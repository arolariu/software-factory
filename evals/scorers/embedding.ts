import type { freeze } from '../experiments/embedding.js';

export interface Observation {
  direction: string;
  kind: 'section' | 'declaration';
  rank: number;
  sectionRank: number;
  zeroOverlap: boolean;
  shape?: ReturnType<typeof freeze>['cases'][number]['shape'];
}

export function mean(values: number[]) {
  if (!values.length) throw new Error('Missing samples');
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function summarize(ranks: number[]) {
  if (ranks.some(n => !Number.isInteger(n) || n < 1)) throw new Error('Invalid answer rank');
  const count = (k: number) => ranks.filter(rank => rank <= k).length;
  return { n: ranks.length, first: count(1), top3: count(3), top8: count(8),
    mrr: mean(ranks.map(n => n <= 8 ? 1 / n : 0)) };
}

export function scores(rows: Observation[], probes: number[]) {
  const group = (subset: Observation[]) => summarize(subset.map(row => row.rank));
  const sections = rows.filter(row => row.kind === 'section');
  const directions = Object.fromEntries([...new Set(rows.map(row => row.direction))].sort().map(direction => {
    const samples = rows.filter(row => row.direction === direction);
    const missed = (kind: string) => samples.filter(row => row.kind === kind && row.rank > 8).length;
    return [direction, { ...group(samples), maxMissPerKind: Math.max(missed('section'), missed('declaration')) }];
  }));
  const cross = group(rows.filter(({ direction }) => direction.slice(0, 2) !== direction.slice(-2))).mrr;
  const kinds = { section: group(sections), declaration: group(rows.filter(row => row.kind === 'declaration')) };
  const sectionOnly = summarize(sections.map(row => row.sectionRank));
  const slices = Object.fromEntries(['short', 'long'].flatMap(shape => {
    const sampled = rows.filter(row => row.shape === shape);
    return sampled.length ? [[shape, group(sampled)]] : [];
  }));
  return { overall: group(rows), directions, kinds, sectionOnly, cross, english: directions['en-en']!.mrr,
    dilution: sectionOnly.mrr - kinds.section.mrr, zeroOverlap: group(rows.filter(row => row.zeroOverlap)),
    ...slices, permanent: summarize(probes) };
}

export function assess(result: ReturnType<typeof scores>, control: { english: number; cross: number }) {
  const failures = [];
  if (Object.keys(result.directions).length !== 9) failures.push('directions');
  for (const [direction, s] of Object.entries(result.directions)) {
    if (s.n !== 9 || s.first < 3 || s.top3 < 6 || s.top8 < 8 || s.mrr < 0.55 || s.maxMissPerKind > 1) {
      failures.push(direction);
    }
  }
  for (const [kind, s] of Object.entries(result.kinds)) {
    if (s.mrr < 0.70 || s.top8 / s.n < 0.90) failures.push(kind);
  }
  if (control.english - result.english > 0.15) failures.push('english-regression');
  if (result.cross - control.cross < 0.15) failures.push('cross-gain');
  if (result.dilution > 0.08) failures.push('section-dilution');
  const p = result.permanent;
  if (p.n !== 6 || p.top8 < 6 || p.top3 < 5 || p.mrr < 0.60) failures.push('permanent');
  return failures;
}

const limits = {
  assets: 600 * 1024 ** 2, peakKiB: 1280 * 1024, coldMs: 10_000, fileMs: 150, queryMs: 120,
  shard: 4 * 1024 ** 2, index: 64 * 1024 ** 2, retained: 80 * 1024 ** 2,
};

type Costs = Record<keyof typeof limits, number> & { targetMs: Record<string, number> };

export function costsExceeded(costs: Costs) {
  const failures: string[] = [];
  function check(key: string, value: number, limit: number) {
    if (!Number.isFinite(value) || value <= 0 || value > limit) failures.push(key);
  }
  for (const key of Object.keys(limits) as (keyof typeof limits)[]) check(key, costs[key], limits[key]);
  for (const [direction, value] of Object.entries(costs.targetMs)) check(`target:${direction}`, value, 225);
  return failures;
}
