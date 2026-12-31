import { sha256Hex } from '../../core/security/digest.js';
import type { FileFacts, ResolvedGraph } from './types.js';

type Edges = ResolvedGraph['entries'][number]['edges'];

function nodes({ file, records }: FileFacts) {
  const source = sha256Hex(file.path);
  const anchors = new Map<string, string | null>();
  const edges: Edges = [];
  for (const [i, record] of records.entries()) {
    const { kind, id, start, end, sourceId } = record;
    edges.push({ kind: kind === 'section' ? 'contains' : 'defines', source, start, end, state: 'resolved', target: id });
    if (kind === 'section' && records[i - 1]?.sourceId === sourceId) continue;
    const key = kind === 'section' ? record.anchorId : sha256Hex(record.title);
    if (key) anchors.set(key, anchors.has(key) ? null : id);
  }
  return { source, anchors, entry: { edges, inbound: 0 } };
}

export function resolveGraph(files: readonly FileFacts[]): ResolvedGraph {
  const index = files.map(nodes);
  const paths = new Map(index.map(node => [node.source, node]));
  const coverage = { resolved: 0, missing: 0, ambiguous: 0, unsupported: 0 };
  for (const [i, { records, links }] of files.entries()) {
    const { source: fileId, entry } = index[i]!;
    let cursor = 0;
    for (const { kind, start, end, pathId, anchorId } of links) {
      while (cursor < records.length && records[cursor]!.end <= start) cursor++;
      const origin = records[cursor];
      const source = kind === 'link' && origin && origin.start <= start ? origin.id : fileId;
      const dest = paths.get(pathId);
      // A file target stays a file. Only a unique, explicitly supplied fragment can target a record.
      const target = anchorId ? dest?.anchors.get(anchorId) : dest?.source;
      const state = target === undefined ? 'missing' : target === null ? 'ambiguous' : 'resolved';
      if (target) dest!.entry.inbound++;
      coverage[state]++;
      entry.edges.push({ source, kind, start, end, state, target: target ?? null });
    }
  }
  return { entries: index.map(node => node.entry), coverage };
}
