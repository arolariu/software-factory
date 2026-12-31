import type { IndexedFile } from './shards.js';
import type { Corpus, EvidenceCandidate, RetrievalPolicy } from './types.js';

type Entry = Corpus['entries'][number];

export function linkIndex(files: readonly IndexedFile[], entries: readonly Entry[]) {
  const records = new Map(entries.map(entry => [entry.record.id, entry]));
  const outgoing = new Map<Entry, Map<string, Entry>>();
  for (const { file, edges } of files) {
    for (const edge of edges) {
      // Only explicit fragments join two records. File links, imports
      // and containment have at least one file endpoint.
      if (edge.kind !== 'link' || edge.state !== 'resolved' || !edge.target) continue;
      const source = records.get(edge.source);
      const target = records.get(edge.target);
      if (source?.file !== file || !target || source.duplicateKey === target.duplicateKey) continue;
      // A split link cannot be attributed to its first passage alone.
      if (edge.start < source.record.start || edge.end > source.record.end) continue;
      const targets = outgoing.get(source) ?? new Map<string, Entry>();
      const previous = targets.get(target.duplicateKey);
      if (!previous || target.record.id < previous.record.id) targets.set(target.duplicateKey, target);
      outgoing.set(source, targets);
    }
  }
  const links = new Map<Entry, readonly Entry[]>();
  // Map slots and array headers/slots only: keys and entries are shared.
  let bytes = 1024 + records.size * 128;
  for (const [source, targets] of outgoing) {
    const sorted = [...targets.values()].sort((a, b) => a.record.id < b.record.id ? -1 : 1);
    links.set(source, Object.freeze(sorted));
    bytes += 256 + sorted.length * 16;
  }
  return {
    bytes,
    lookup: (id: string) => records.get(id),
    targets: (entry: Entry) => links.get(entry) ?? [],
    close() {
      links.clear();
      records.clear();
    },
  };
}

export function candidate(corpus: Corpus, { file, record, duplicateKey }: Entry,
  observations: EvidenceCandidate['observations']): EvidenceCandidate {
  const { id, sourceId, kind, title, start, end, length } = record;
  return {
    id, sourceId, kind, title, start, end, path: file.path, duplicateKey,
    ...(record.kind === 'declaration' && { signature: record.signature }),
    nameMatch: null, expandedNameMatch: null,
    lexical: { length, documents: corpus.entries.length, terms: [] }, observations,
  };
}

function origins(seeds: readonly EvidenceCandidate[]) {
  // Interleave the independent channel orders, never their raw scores.
  return seeds.flatMap(seed => seed.observations.filter(item => item.channel !== 'graph')
    .map(item => ({ id: seed.id, rank: item.rank })))
    .sort((a, b) => a.rank - b.rank || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function neighbors(corpus: Corpus, seeds: readonly EvidenceCandidate[], blocked: Pick<ReadonlySet<number>, 'has'>,
  signal: AbortSignal, policy: RetrievalPolicy): readonly EvidenceCandidate[] {
  signal.throwIfAborted();
  const selected = new Set<string>();
  const results: EvidenceCandidate[] = [];
  for (const { id } of origins(seeds)) {
    const source = corpus.lookup(id);
    if (!source || blocked.has(source.exclusionKey) || selected.has(source.duplicateKey)) continue;
    let count = 0;
    for (const target of corpus.targets(source)) {
      signal.throwIfAborted();
      if (blocked.has(target.exclusionKey)) continue;
      results.push(candidate(corpus, target, [{ channel: 'graph', rank: results.length + 1, score: 1, originId: id }]));
      if (results.length === policy.perChannel) return results;
      if (++count === policy.graphFanOut) break;
    }
    if (count) selected.add(source.duplicateKey);
    if (selected.size === policy.graphSeeds) break;
  }
  return results;
}
