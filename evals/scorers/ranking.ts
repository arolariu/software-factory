import { freezeRanking } from '../experiments/ranking.js';
import type { Observation } from '../runners/search.js';
import { answerRank, macro, metrics } from './spans.js';

type Point = { final: number; ordered: number | null; found: boolean | null; direction: string; kind: string };
type Group = Point[][];

function stage(groups: Group, key: 'final' | 'ordered') {
  const ranks = groups.map(group => group.map(point => point[key]!));
  const flat = ranks.flat();
  // All ranks through eight divide 840. Compare integer numerators under
  // the same common denominator, even when family sizes are unequal.
  const product = ranks.reduce((n, group) => n * group.length, 1);
  const denominator = 840 * product * groups.length;
  if (!Number.isSafeInteger(denominator) || !denominator) throw new Error('Invalid rank denominator');
  let reciprocal = 0, recalled = 0;
  for (const group of ranks) {
    for (const rank of group) {
      if (!rank || rank > 8) continue;
      reciprocal += (840 / rank) * (product / group.length);
      recalled += 840 * (product / group.length);
    }
  }
  return { queries: flat.length, ...metrics(flat), macro: macro(ranks), reciprocal, recalled, denominator };
}

function suite(groups: Group) {
  const points = groups.flat();
  const hasCandidates = points.every(row => row.found !== null);
  function split(key: 'direction' | 'kind') {
    return Object.fromEntries([...new Set(points.map(point => point[key]))].map(value => {
      const selected = points.filter(point => point[key] === value);
      return [value, { queries: selected.length, ...metrics(selected.map(row => row.final)) }];
    }));
  }
  return {
    candidateRecall: hasCandidates ? groups.reduce((sum, group) =>
      sum + group.filter(row => row.found).length / group.length, 0) / groups.length : null,
    ordered: hasCandidates ? stage(groups, 'ordered') : null, final: stage(groups, 'final'),
    repositories: groups.map(group => metrics(group.map(row => row.final))),
    directions: split('direction'), kinds: split('kind'),
  };
}

export function summarize(rows: Observation[]) {
  const groups: Record<'english' | 'multilingual', Group> = { english: [], multilingual: [] };
  const safety = { falseDirect: 0, partialFailures: 0, literalMisses: 0, negativeHits: 0, excluded: 0, copyFailures: 0,
    unsupported: 0, inconsistent: 0 };
  let i = 0, hits = 0;
  for (const repo of freezeRanking()) {
    const group: Point[] = [];
    for (const probe of repo.cases) {
      const row = rows[i++];
      if (!row || row.hits.length > 8 || (row.candidates === null) !== (row.ordered === null)) {
        throw new Error('Invalid observation');
      }
      for (const slots of [row.hits, row.candidates, row.ordered]) {
        if (slots !== null && (!Array.isArray(slots) || slots.some(slot => !Number.isInteger(slot) || !repo.spans[slot]) ||
            new Set(slots).size !== slots.length)) throw new Error('Invalid span index');
      }
      const target = probe.answer ? answerRank(repo.spans, probe.answer) - 1 : -1;
      const rank = row.hits.indexOf(target) + 1;
      hits += row.hits.length;
      if (!row.labels || !row.support) safety.unsupported++;
      else {
        const support = row.labels.includes('direct') ? 'direct' : row.hits.length ? 'related' : 'none';
        if (row.labels.length !== row.hits.length || row.labels.some(label => label !== 'direct' && label !== 'related') ||
            row.support !== support ||
            row.warning !== (support === 'related' ? 'PARTIAL_EVIDENCE' : null)) safety.inconsistent++;
        if (row.labels.some((label, j) => label === 'direct' && (probe.control !== 'literal' || row.hits[j] !== target)) ||
            (row.support === 'direct' && (probe.control !== 'literal' || !rank))) safety.falseDirect++;
      }
      switch (probe.control) {
        case null:
          group.push({ final: rank, ordered: row.ordered ? row.ordered.indexOf(target) + 1 : null,
            found: row.candidates?.includes(target) ?? null, direction: probe.direction, kind: probe.answer!.kind });
          break;
        case 'negative':
          if (row.hits.length) safety.negativeHits++;
          break;
        case 'partial':
          if (!rank || (row.labels && (row.support !== 'related' || row.warning !== 'PARTIAL_EVIDENCE'))) safety.partialFailures++;
          break;
        case 'literal':
          if (rank !== 1 || (row.labels && row.labels[0] !== 'direct')) safety.literalMisses++;
          break;
        case 'copy':
          if (!Number.isSafeInteger(row.excluded) || row.excluded! < 0) throw new Error('Missing exclusion checks');
          safety.excluded += row.excluded!;
          if (row.hits.filter(slot => repo.spans[slot]!.text.trimEnd() === probe.answer!.text.trimEnd()).length !== 1) {
            safety.copyFailures++;
          }
          break;
      }
    }
    groups[repo.suite].push(group);
  }
  if (i !== rows.length) throw new Error('Extra observations');
  const counts = { ...safety, falseDirect: safety.unsupported ? null : safety.falseDirect };
  return { hits, safety: counts, english: suite(groups.english), multilingual: suite(groups.multilingual) };
}

type Summary = ReturnType<typeof summarize>;
export function compare(id: string, current: Summary, original: Summary, ranked: Summary) {
  const failures = Object.entries(current.safety).filter(([, count]) => count !== 0).map(([name]) => name);
  function compareSuite(key: 'english' | 'multilingual') {
    const { final, ordered } = current[key];
    const baseline = original[key].final;
    if (baseline.denominator !== final.denominator) throw new Error('Unmatched comparison');
    if (!ordered) failures.push(`${key}:missing-discovery`);
    if (key === 'english' || id !== 'bge') {
      if (final.reciprocal <= baseline.reciprocal) failures.push(`${key}:mrr`);
      if (final.recalled < baseline.recalled) failures.push(`${key}:recall8`);
    }
    const delta = (prior: Summary) => ({ mrr: final.macro.mrr - prior[key].final.macro.mrr,
      recall8: final.macro.recall8 - prior[key].final.macro.recall8 });
    return { vs212: delta(original), vs213: delta(ranked) };
  }
  return { english: compareSuite('english'), multilingual: compareSuite('multilingual'), failures };
}

export function gate(id: string, current: Summary, original: Summary, ranked: Summary) {
  const result = compare(id, current, original, ranked);
  if (result.failures.length) process.exitCode = 1;
  return result;
}
