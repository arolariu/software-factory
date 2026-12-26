import SQLite from 'better-sqlite3';
import { sha256Hex } from '../../core/security/digest.js';
import { analyzeQuery, cancellationTerm, classify, matchesObject, supportFor } from './admission.js';
import { terms, tokens } from './lexical.js';
import { decodeVector, type IndexedFile } from './shards.js';
import type { EvidenceQuery } from './types.js';

const poolSize = 64;
type Query = ReturnType<typeof analyzeQuery>;

export function prepareCorpus(files: IndexedFile[], dimensions: number) {
  const entries = files.flatMap(({ file, records, vectors }) => records.map((record, index) => ({
    file, record,
    // The same passage can be copied into a different blob or embedded in a
    // different batch. Neither the blob nor the quantized vector identifies it.
    key: record.kind === 'section' && record.terms.length ? sha256Hex(JSON.stringify(record.terms)) :
      `${file.blob}:${record.start}:${record.end}`,
    vector: record.kind === 'section' ? decodeVector(vectors[index]!, dimensions) : null,
  })));
  const frequencies = new Map<string, number>();
  let sections = 0;
  for (const { record } of entries) {
    if (record.kind !== 'section') continue;
    sections++;
    for (const word of record.terms) {
      const count = frequencies.get(word);
      if (count || frequencies.size < 65_536) frequencies.set(word, (count ?? 0) + 1);
    }
  }
  const db = new SQLite(':memory:');
  try {
    db.exec("PRAGMA temp_store=MEMORY; CREATE VIRTUAL TABLE symbols USING fts5(title,path,signature,content='')");
    const insert = db.prepare('INSERT INTO symbols(rowid,title,path,signature) VALUES(?,?,?,?)');
    db.transaction(() => {
      entries.forEach(({ file, record }, id) => {
        if (record.kind !== 'declaration') return;
        insert.run(id, tokens(record.title).join(' '), tokens(file.path).join(' '), tokens(record.signature!).join(' '));
      });
    })();
    const symbols = db.prepare<[string], { rowid: number; weight: number }>(
      'SELECT rowid, -bm25(symbols,4,1,1) AS weight FROM symbols WHERE symbols MATCH ? ORDER BY weight DESC,rowid');
    const bytes = Number(db.pragma('page_count', { simple: true })) * Number(db.pragma('page_size', { simple: true }));
    // Keys reuse indexed term strings. Charge the cache for the additional map slots.
    return { entries, symbols, sections, frequencies, bytes: bytes + frequencies.size * 64, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}

type Corpus = ReturnType<typeof prepareCorpus>;
type Entry = Corpus['entries'][number];

export function exclusions(corpus: Corpus, ids: readonly string[] = []) {
  const excluded = new Set(ids);
  return new Set(corpus.entries.filter(({ record }) => excluded.has(record.id) || excluded.has(record.sourceId))
    .map(entry => entry.key));
}

function candidate(entry: Entry, lexical: number, semantic: number, support: 'direct' | 'related', exact = false) {
  const { file, record, key } = entry;
  const { id, sourceId, title, kind, start, end } = record;
  const score = exact ? 1 : kind === 'section' ? semantic : lexical;
  return { key, record, exact, hit: { id, sourceId, title, kind, start, end, path: file.path, lexical, semantic, score, support } };
}
type Candidate = ReturnType<typeof candidate>;

function distinct(items: Candidate[], limit: number) {
  const seen = new Set<string>();
  const results: Candidate[] = [];
  for (const item of items) {
    const { key, hit } = item;
    if (seen.has(key) || results.some(({ hit: other }) =>
      other.path === hit.path && other.start < hit.end && hit.start < other.end)) continue;
    seen.add(key);
    results.push(item);
    if (results.length === limit) break;
  }
  return results;
}

function combine(docs: Candidate[], code: Candidate[], limit: number, query: Query) {
  const selected = code.filter(item => item.exact);
  const descriptive = code.slice(selected.length);
  const top = descriptive[0];
  const matched = query.required.filter(term => top?.record.terms.includes(term)).length;
  const preferCode = matched >= 2 && matched >= query.required.length * 0.75 && !query.text.endsWith('?');
  const [primary, secondary] = preferCode ? [descriptive, docs] : [docs, descriptive];
  const stride = preferCode ? 2 : 3;
  // Compare strength within channels only. Don't reserve space for absent matches.
  for (let i = 0; selected.length < limit && (i * stride < primary.length || i < secondary.length); i++) {
    selected.push(...primary.slice(i * stride, (i + 1) * stride));
    const next = secondary[i];
    if (next) selected.push(next);
  }
  return selected.slice(0, limit);
}

function literalSymbols(corpus: Corpus, text: string, excluded: Set<string>) {
  const folded = text.toLowerCase();
  const matches = [];
  for (const entry of corpus.entries) {
    const { record, key } = entry;
    if (record.kind !== 'declaration' || excluded.has(key)) continue;
    const title = record.title.toLowerCase();
    if (title !== folded && !title.endsWith(`.${folded}`)) continue;
    const priority = record.title === text ? 0 : title === folded ? 1 : 2;
    matches.push({ entry, priority });
  }
  matches.sort((a, b) => a.priority - b.priority || (a.entry.record.id < b.entry.record.id ? -1 : 1));
  return distinct(matches.map(({ entry }) => candidate(entry, 1, 0, 'direct', true)), poolSize);
}

function symbolsFor(corpus: Corpus, query: Query, excluded: Set<string>) {
  const { words } = query;
  const code = literalSymbols(corpus, query.text, excluded);
  const seen = new Set(code.map(item => item.key));
  let candidates = code.length;
  if (!words.length || code.length === poolSize) return { code, candidates };
  const expression = words.map(word => `"${word}"`).join(' OR ');
  for (const { rowid, weight } of corpus.symbols.iterate(expression)) {
    const entry = corpus.entries[rowid]!;
    if (excluded.has(entry.key) || seen.has(entry.key)) continue;
    candidates++;
    const support = classify(entry.record, query, 0);
    if (!support) continue;
    seen.add(entry.key);
    code.push(candidate(entry, weight / (1 + weight), 0, support));
    if (code.length === poolSize) break;
  }
  return { code, candidates };
}

function proseScore(corpus: Corpus, query: Query) {
  const weights = query.required.slice(0, 64).map(word => ({
    word, weight: Math.log1p(corpus.sections / (1 + (corpus.frequencies.get(word) ?? 1))),
  }));
  const total = weights.reduce((sum, item) => sum + item.weight, 0) || 1;
  const coverage = (words: string[]) =>
    weights.reduce((sum, item) => words.includes(item.word) ? sum + item.weight : sum, 0) / total;
  const { objects } = query;
  return (entry: Entry, semantic: number) => {
    const { record, file } = entry;
    // Matching the action without its object must not promote a different operation.
    if (objects.length && !matchesObject(record.terms, objects)) return semantic;
    const heading = record.title === file.path ? [] : terms(record.title);
    const bonus = objects.length && heading.some(cancellationTerm) ? 0.09 : 0;
    return semantic + 0.07 * coverage(record.terms) + 0.04 * coverage(heading) + bonus;
  };
}

export function rank(corpus: Corpus, query: EvidenceQuery, vector: Float32Array,
  similarity: (left: Float32Array, right: Float32Array) => number) {
  const limit = Math.min(20, query.limit ?? 8);
  const filters = analyzeQuery(query);
  const { words } = filters;
  const excluded = exclusions(corpus, query.excluded);
  const docs: (Candidate & { priority: number })[] = [];
  const priority = proseScore(corpus, filters);
  const { code, candidates } = symbolsFor(corpus, filters, excluded);
  let count = candidates;
  for (const entry of corpus.entries) {
    if (!words.length || !entry.vector || excluded.has(entry.key)) continue;
    const semantic = similarity(vector, entry.vector);
    if (!Number.isFinite(semantic) || semantic < 0.5) continue;
    count++;
    const overlap = words.some(term => entry.record.terms.includes(term));
    const support = classify(entry.record, filters, semantic);
    if (support) docs.push({ ...candidate(entry, Number(overlap), semantic, support), priority: priority(entry, semantic) });
  }
  docs.sort((a, b) => b.priority - a.priority || (a.hit.id < b.hit.id ? -1 : 1));
  const selected = combine(distinct(docs, poolSize), distinct(code, poolSize), limit, filters);
  return { hits: selected.map(item => item.hit), candidates: count, ...supportFor(selected, filters.names) };
}
