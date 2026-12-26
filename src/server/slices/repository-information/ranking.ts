import SQLite from 'better-sqlite3';
import { analyzeQuery, classify, supportFor } from './admission.js';
import { tokens } from './lexical.js';
import { decodeVector, type IndexedFile } from './shards.js';
import type { EvidenceQuery } from './types.js';

export function prepareCorpus(files: IndexedFile[], dimensions: number) {
  const entries = files.flatMap(({ file, records, vectors }) => records.map((record, index) => ({
    file, record, key: `${file.blob}:${record.start}:${record.end}`,
    vector: record.kind === 'section' ? decodeVector(vectors[index]!, dimensions) : null,
  })));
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
    return { entries, symbols, bytes, close: () => db.close() };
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

function combine(docs: Candidate[], code: Candidate[], limit: number) {
  // Scores are local to each channel. Share space, filling unused slots from the other list.
  const [first, second] = code[0]?.exact ? [code, docs] : [docs, code];
  const take = Math.max(Math.ceil(limit / 2), limit - second.length);
  return [...first.slice(0, take), ...second].slice(0, limit);
}

function symbolsFor(corpus: Corpus, query: ReturnType<typeof analyzeQuery>, excluded: Set<string>) {
  const text = query.text.toLowerCase();
  const { words } = query;
  // Look up exact names before the candidate cap, including reserved words and short names.
  const code = corpus.entries.filter(({ record, key }) => record.kind === 'declaration' && !excluded.has(key) &&
    (record.title.toLowerCase() === text || record.title.toLowerCase().endsWith(`.${text}`)))
    .slice(0, 64).map(entry => candidate(entry, 1, 0, 'direct', true));
  const exact = new Set(code.map(item => item.hit.id));
  let candidates = code.length;
  if (!words.length || code.length === 64) return { code, candidates };
  const expression = words.map(word => `"${word}"`).join(' OR ');
  for (const { rowid, weight } of corpus.symbols.iterate(expression)) {
    const entry = corpus.entries[rowid]!;
    if (excluded.has(entry.key) || exact.has(entry.record.id)) continue;
    candidates++;
    const support = classify(entry.record, query, 0);
    if (!support) continue;
    code.push(candidate(entry, weight / (1 + weight), 0, support));
    if (code.length === 64) break;
  }
  return { code, candidates };
}

export function rank(corpus: Corpus, query: EvidenceQuery, vector: Float32Array,
  similarity: (left: Float32Array, right: Float32Array) => number) {
  const limit = Math.min(20, query.limit ?? 8);
  const filters = analyzeQuery(query);
  const { words } = filters;
  const excluded = exclusions(corpus, query.excluded);
  const docs: Candidate[] = [];
  const { code, candidates } = symbolsFor(corpus, filters, excluded);
  let count = candidates;
  for (const entry of corpus.entries) {
    if (!words.length || !entry.vector || excluded.has(entry.key)) continue;
    const semantic = similarity(vector, entry.vector);
    if (!Number.isFinite(semantic) || semantic < 0.5) continue;
    count++;
    const overlap = words.some(term => entry.record.terms.includes(term));
    const support = classify(entry.record, filters, semantic);
    if (support) docs.push(candidate(entry, Number(overlap), semantic, support));
  }
  docs.sort((a, b) => b.hit.score - a.hit.score || (a.hit.id < b.hit.id ? -1 : 1));
  const selected = combine(distinct(docs, limit), distinct(code, limit), limit);
  return { hits: selected.map(item => item.hit), candidates: count, ...supportFor(selected, filters.names) };
}
