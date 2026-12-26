import { terms } from './lexical.js';
import { decodeVector, type IndexedFile } from './shards.js';
import type { EvidenceQuery } from './types.js';

export function prepareCorpus(files: IndexedFile[], dimensions: number) {
  const frequency = new Map<string, number>();
  const entries = files.flatMap(({ file, records, vectors, inbound }) => records.map((record, index) => {
    for (const term of record.terms) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    const key = `${file.blob}:${record.start}:${record.end}`;
    return { file, record, inbound, key, vector: decodeVector(vectors[index]!, dimensions) };
  }));
  return { frequency, entries };
}

type Corpus = ReturnType<typeof prepareCorpus>;

export function exclusions(corpus: Corpus, ids: readonly string[] = []) {
  const excluded = new Set(ids);
  return new Set(corpus.entries.filter(({ record }) => excluded.has(record.id) || excluded.has(record.sourceId))
    .map(entry => entry.key));
}

function cosine(a: Float32Array, b: Float32Array) {
  let dot = 0, left = 0, right = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    left += a[i]! ** 2;
    right += b[i]! ** 2;
  }
  return left && right ? dot / Math.sqrt(left * right) : 0;
}

export function rank(corpus: Corpus, query: EvidenceQuery, vector: Float32Array) {
  const { entries, frequency } = corpus;
  const words = new Set(terms([query.text, ...(query.expanded ?? [])].join(' ')));
  const excluded = exclusions(corpus, query.excluded);
  const candidates = entries.filter(entry => !excluded.has(entry.key)).map(({ file, record, vector: stored, inbound, key }) => {
    const { id, sourceId, title, kind, start, end } = record;
    const matching = record.terms.filter(word => words.has(word));
    const weight = matching.reduce((n, term) => n + Math.log1p(entries.length / frequency.get(term)!), 0);
    const lexical = weight / (1 + weight);
    const semantic = cosine(stored, vector);
    const score = lexical * 0.55 + Math.max(0, semantic) * 0.45 + Math.min(inbound, 5) * 0.005;
    return { key, hit: { id, sourceId, title, kind, start, end, path: file.path, lexical, semantic, score } };
  }).filter(({ hit }) => hit.lexical > 0 || hit.semantic >= 0.15);
  candidates.sort((a, b) => b.hit.score - a.hit.score || (a.hit.id < b.hit.id ? -1 : 1));
  const seen = new Set<string>();
  const hits: Array<typeof candidates[number]['hit']> = [];
  for (const { hit, key } of candidates) {
    if (seen.has(key) || (!hit.lexical && hit.semantic < 0.35)) continue;
    if (hits.some(other => other.path === hit.path && other.start < hit.end && hit.start < other.end)) continue;
    seen.add(key);
    hits.push(hit);
    if (hits.length >= Math.min(20, query.limit ?? 8)) break;
  }
  return { hits, candidates: candidates.length };
}
