import { classify, nameGaps } from './admission.js';
import type { EvidenceCandidate, EvidenceQuery } from './types.js';

type Observation = EvidenceCandidate['observations'][number];

interface RankedEvidence {
  hits: readonly (EvidenceCandidate & { support: 'direct' | 'related' })[];
  support: 'direct' | 'related' | 'none';
  warning: 'PARTIAL_EVIDENCE' | null;
  gaps: readonly { start: number; end: number }[];
  rejected: number;
  queryPolicyVersion: number;
}

export const queryPolicyVersion = 2;
const strength = { literal: 3, folded: 2, suffix: 1 };

function namePriority({ nameMatch, expandedNameMatch }: EvidenceCandidate) {
  if (nameMatch) return 3 + strength[nameMatch];
  return expandedNameMatch ? strength[expandedNameMatch] : 0;
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function groupById(candidates: readonly EvidenceCandidate[]) {
  const groups = new Map<string, { hit: EvidenceCandidate; best: Map<string, Observation> }>();
  for (const hit of candidates) {
    const group = groups.get(hit.id) ?? { hit, best: new Map<string, Observation>() };
    groups.set(hit.id, group);
    for (const item of hit.observations) {
      // Preserve distinct link origins for resolution, not as extra votes.
      const key = item.channel === 'graph' ? `graph:${item.originId}` : item.channel;
      const previous = group.best.get(key);
      if (!previous || item.rank < previous.rank) group.best.set(key, item);
    }
  }
  return groups.values();
}

function score(hit: EvidenceCandidate, best: ReadonlyMap<string, Observation>) {
  // Add in rank order so equivalent rank multisets tie even in floating point.
  const observations = [...best]
    .sort(([keyA, a], [keyB, b]) => a.rank - b.rank || compare(keyA, keyB))
    .map(([, item]) => item);
  let fusion = 0;
  let graph = Number.MAX_SAFE_INTEGER;
  for (const { channel, rank } of observations) {
    // A link derives from a direct seed. Use it for navigation after direct RRF.
    if (channel === 'graph') graph = Math.min(graph, rank);
    else fusion += 1 / (60 + rank);
  }
  return { hit: { ...hit, observations }, name: namePriority(hit), fusion, graph };
}

function select<T extends ReturnType<typeof score>>(ranked: T[]) {
  ranked.sort((a, b) => b.name - a.name || b.fusion - a.fusion || a.graph - b.graph || compare(a.hit.id, b.hit.id));

  const selected: T['hit'][] = [];
  const copies = new Set<string>();
  for (const { hit } of ranked) {
    if (copies.has(hit.duplicateKey)) continue;
    if (selected.some(other => other.path === hit.path && other.start < hit.end && hit.start < other.end)) continue;
    copies.add(hit.duplicateKey);
    selected.push(hit);
  }
  return selected;
}

export function selectCandidates(_query: EvidenceQuery, candidates: readonly EvidenceCandidate[]): readonly EvidenceCandidate[] {
  return select(Array.from(groupById(candidates), ({ hit, best }) => score(hit, best)));
}

export function rank(query: EvidenceQuery, candidates: readonly EvidenceCandidate[]): RankedEvidence {
  const { limit = 8 } = query;
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('INVALID_REQUEST');
  const eligible = [];
  let rejected = 0;
  // Channel fragments of one ID can corroborate each other. A rejected ID
  // must not suppress an eligible copy or overlapping span.
  for (const { hit, best } of groupById(candidates)) {
    const item = score(hit, best);
    const support = classify(query, item.hit);
    if (support) eligible.push({ ...item, hit: { ...item.hit, support } });
    else rejected++;
  }
  const hits = select(eligible).slice(0, Math.min(20, limit));
  const support = hits.some(hit => hit.support === 'direct') ? 'direct' : hits.length ? 'related' : 'none';
  return {
    hits, support, rejected, queryPolicyVersion,
    warning: support === 'related' ? 'PARTIAL_EVIDENCE' : null,
    gaps: support === 'related' ? nameGaps(query.text, hits) : [],
  };
}
