import type { EvidenceCandidate, EvidenceQuery } from './types.js';

type Observation = EvidenceCandidate['observations'][number];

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

// Discovery already projected original and expanded name matches and applied
// exclusions. The caller admits eligible records before selection and caps after.
export function selectCandidates(_query: EvidenceQuery, candidates: readonly EvidenceCandidate[]): readonly EvidenceCandidate[] {
  const ranked = Array.from(groupById(candidates), ({ hit, best }) => score(hit, best));
  ranked.sort((a, b) => b.name - a.name || b.fusion - a.fusion || a.graph - b.graph || compare(a.hit.id, b.hit.id));

  const selected: EvidenceCandidate[] = [];
  const copies = new Set<string>();
  for (const { hit } of ranked) {
    if (copies.has(hit.duplicateKey)) continue;
    if (selected.some(other => other.path === hit.path && other.start < hit.end && hit.start < other.end)) continue;
    copies.add(hit.duplicateKey);
    selected.push(hit);
  }
  return selected;
}
