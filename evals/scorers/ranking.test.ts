import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { freezeRanking, verifyRanking } from '../experiments/ranking.js';
import { originals, verifyOriginal } from '../experiments/originals.js';
import { candidates, verifyCapture } from '../experiments/candidates.js';
import type { Observation } from '../runners/search.js';
import { compare, summarize } from './ranking.js';
import { answerRank } from './spans.js';

it('refuses changed candidate ranks even when the input dataset and model still match', () => {
  const capture = candidates();
  capture.frames[0]!.candidates[0]!.observations[0]!.rank++;
  expect(() => verifyCapture(Buffer.from(JSON.stringify(capture) + '\n'))).toThrow('candidate fingerprint');
});

it('rejects changed or substituted original observations and does not infer missing scores', () => {
  const { original, ranked } = originals();
  expect(original.english.candidateRecall).toBeNull();
  expect(original.safety.falseDirect).toBeNull();
  expect(ranked.multilingual.ordered).toBeNull();
  expect(original.safety.unsupported).toBeGreaterThan(0);
  const bytes = readFileSync(new URL('../results/ranking-v1/original-212.json', import.meta.url));
  expect(() => verifyOriginal(213, bytes)).toThrow('fingerprint');
  bytes[100] = bytes[100]! ^ 1;
  expect(() => verifyOriginal(212, bytes)).toThrow('fingerprint');
});

it('rejects changed source bytes, edited answers and dropped questions before loading any model', () => {
  const input = freezeRanking();
  expect(input.filter(repo => repo.suite === 'english').length).toBeGreaterThan(1);
  for (const repo of input) {
    const cases = repo.cases.filter(item => item.control === null);
    expect(new Set(cases.map(item => item.direction)).size).toBe(repo.suite === 'english' ? 1 : 9);
    expect(new Set(cases.map(item => item.answer?.kind)).size).toBe(2);
    expect(new Set(repo.cases.map(item => item.control))).toEqual(new Set([null, 'negative', 'partial', 'literal', 'copy']));
    expect(repo.spans.length).toBeGreaterThan(16);
  }
  for (const change of [
    () => { input[0]!.files['README.md'] += ' '; },
    () => { input[1]!.cases[0]!.answer!.end--; },
    () => { input[2]!.cases.pop(); },
  ]) {
    const fresh = structuredClone(input);
    change();
    expect(() => verifyRanking(input)).toThrow('fingerprint');
    input.splice(0, input.length, ...fresh);
  }
});

function ideal(offset = false) {
  return freezeRanking().flatMap(repo => repo.cases.map(probe => {
    const target = probe.answer ? answerRank(repo.spans, probe.answer) - 1 : -1;
    const hits = target < 0 ? [] : offset && !probe.control ? [0, target] : [target];
    const direct = probe.control === 'literal';
    return {
      candidates: hits, ordered: hits, hits, labels: hits.map(() => direct ? 'direct' as const : 'related' as const),
      support: direct ? 'direct' as const : hits.length ? 'related' as const : 'none' as const,
      warning: !direct && hits.length ? 'PARTIAL_EVIDENCE' as const : null,
      excluded: probe.control === 'copy' ? 0 : null,
    } satisfies Observation;
  }));
}

it('requires strict macro improvement and no recall loss independently for each shipping suite', () => {
  const best = ideal(), slow = ideal(true);
  const prior = summarize(slow);
  const tied = compare('granite', prior, prior, prior);
  expect(tied.failures).toEqual(['english:mrr', 'multilingual:mrr']);
  expect(compare('granite', summarize(best), prior, prior).failures).toEqual([]);
  const combined = slow.map((row, i) => i < 48 ? best[i]! : row);
  expect(compare('bge', summarize(combined), prior, prior).failures).toEqual([]);
  expect(compare('bekko8', summarize(combined), prior, prior).failures).toEqual(['multilingual:mrr']);
  best[0]!.hits = [];
  best[0]!.labels = [];
  const changed = summarize(best);
  expect(changed.english.final.macro.recall8).toBeCloseTo((5 / 6 + 1 + 1) / 3, 14);
  expect(changed.english.candidateRecall).toBe(1);
  expect(changed.english.ordered!.macro.mrr).toBe(1);
  expect(compare('granite', changed, prior, prior).failures).toContain('english:recall8');
});

it('refuses missing inputs or unverified positions instead of silently removing misses', () => {
  const rows = ideal();
  expect(() => summarize(rows.slice(1))).toThrow();
  rows[0]!.hits = [-1];
  expect(() => summarize(rows)).toThrow();
  const corrupt: Observation[] = ideal();
  corrupt[0]!.ordered = null;
  expect(() => summarize(corrupt)).toThrow();
  corrupt[0]!.ordered = [];
  corrupt[0]!.labels = JSON.parse('[null]');
  expect(summarize(corrupt).safety.inconsistent).toBeGreaterThan(0);
});

it('detects fabricated direct claims, missing partial warnings, collapsed literals and failed abstention', () => {
  const rows = ideal();
  const probes = freezeRanking().flatMap(repo => repo.cases);
  const partial = rows[probes.findIndex(p => p.control === 'partial')]!;
  partial.warning = null;
  rows[0]!.labels = ['direct'];
  rows[probes.findIndex(p => p.control === 'literal')]!.hits = [0];
  rows[probes.findIndex(p => p.control === 'negative')]!.hits = [0];
  expect(summarize(rows).safety).toMatchObject({ falseDirect: 2, partialFailures: 1, literalMisses: 1, negativeHits: 1 });
});

it.each(['copy', 'recall'] as const)('returns a nonzero process status for seeded %s failures', fault => {
  const rows = ideal();
  if (fault === 'copy') rows.find(row => row.excluded !== null)!.excluded = 1;
  else rows[0]!.hits = [0];
  const script = `
    import { readFileSync } from 'node:fs';
    import { gate, summarize } from '${new URL('./ranking.ts', import.meta.url).href}';
    const [current, baseline] = JSON.parse(readFileSync(0, 'utf8')).map(summarize);
    gate('granite', current, baseline, baseline);
  `;
  const run = (items: Observation[]) => spawnSync(process.execPath, [
    '--import', new URL('../../scripts/ts-loader.mjs', import.meta.url).href, '--input-type=module', '-e', script,
  ], { input: JSON.stringify([items, ideal(true)]) });
  expect(run(ideal()).status).toBe(0);
  const failed = run(rows);
  expect(failed.stderr.length).toBe(0);
  expect(failed.status).toBe(1);
});
