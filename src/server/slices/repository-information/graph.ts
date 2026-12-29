import { posix } from 'node:path';
import { sha256Hex } from '../../core/security/digest.js';
import { compilerFor } from './policy.js';
import type { AnalyzedFile, ResolvedGraph } from './types.js';

type Edges = ResolvedGraph['entries'][number]['edges'];

function nodes({ file, records }: AnalyzedFile) {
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

function scope(path: string) {
  return compilerFor(path) === 'csharp' ? `csharp:${posix.dirname(path)}` : compilerFor(path);
}

function callTargets(files: readonly AnalyzedFile[]) {
  const declarations = new Map<string, { index: number; scope: ReturnType<typeof scope> }>();
  for (const [i, { file, records }] of files.entries()) {
    const language = compilerFor(file.path);
    if (!language) continue;
    const kinds = language === 'csharp' ? ['method_declaration'] :
      ['function_declaration', 'function_signature', 'generator_function_declaration'];
    for (const record of records) {
      if (record.kind !== 'declaration' || !kinds.includes(record.declarationKind)) continue;
      if (declarations.has(record.id)) throw new Error('Duplicate declaration');
      declarations.set(record.id, { index: i, scope: scope(file.path) });
    }
  }
  return declarations;
}

function addBindings(file: AnalyzedFile, index: ReturnType<typeof nodes>[], i: number,
  declarations: ReturnType<typeof callTargets>, coverage: ResolvedGraph['coverage']) {
  const { source, entry } = index[i]!;
  for (const binding of file.bindings ?? []) {
    if (binding.target) {
      const destination = declarations.get(binding.target);
      if (!destination || destination.scope !== scope(file.file.path)) throw new Error('Invalid binding target');
      index[destination.index]!.entry.inbound++;
    }
    coverage[binding.state]++;
    entry.edges.push({ source, kind: 'call', ...binding });
  }
}

export function resolveGraph(files: readonly AnalyzedFile[]): ResolvedGraph {
  const index = files.map(nodes);
  const paths = new Map(index.map(node => [node.source, node]));
  const declarations = callTargets(files);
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
    addBindings(files[i]!, index, i, declarations, coverage);
  }
  return { entries: index.map(node => node.entry), coverage };
}
