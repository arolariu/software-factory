import SQLite from 'better-sqlite3';
import { terms, tokens } from './lexical.js';
import { decodeVector, type IndexedFile } from './shards.js';
import type { EvidenceQuery } from './types.js';

const filler = new Set('a an and are can do does for from how i in is it my of or the to what where which with not'.split(' '));
const openingVerbs = new Set('add cancel create delete describe explain find get import list open remove show stop update use'.split(' '));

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

function requiredNames(text: string) {
  const required = new Set<string>();
  for (const match of text.normalize('NFKC').matchAll(/`([^`]+)`|[\p{L}\p{N}_]+/gu)) {
    const word = match[0];
    if (match[1]) {
      for (const term of terms(match[1])) required.add(term);
    } else if (/[\p{Ll}\p{N}]\p{Lu}|\p{Lu}{2}|_/u.test(word) ||
      (/^\p{Lu}/u.test(word) && (match.index > 0 || !openingVerbs.has(word.toLowerCase())))) {
      if (!filler.has(word.toLowerCase())) required.add(word.toLowerCase());
    }
  }
  return [...required];
}

function candidate(entry: Entry, lexical: number, semantic: number, exact: boolean) {
  const { file, record, key } = entry;
  const { id, sourceId, title, kind, start, end } = record;
  const score = exact ? 1 : kind === 'section' ? semantic : lexical;
  return { key, exact, hit: { id, sourceId, title, kind, start, end, path: file.path, lexical, semantic, score } };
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
  return [...first.slice(0, take), ...second].slice(0, limit).map(item => item.hit);
}

function constraints(corpus: Corpus, query: EvidenceQuery) {
  const text = query.text.trim().normalize('NFKC');
  const words = terms([text, ...(query.expanded ?? [])].join(' ')).filter(word => !filler.has(word)).slice(0, 64);
  const excluded = exclusions(corpus, query.excluded);
  const required = requiredNames(text);
  const supported = ({ record }: Entry) => required.every(name => record.terms.includes(name));
  return { text: text.toLowerCase(), words, excluded, supported };
}

function symbolsFor(corpus: Corpus, { text, words, excluded, supported }: ReturnType<typeof constraints>) {
  // Look up exact names before the candidate cap, including reserved words and short names.
  const code = corpus.entries.filter(({ record, key }) => record.kind === 'declaration' && !excluded.has(key) &&
    (record.title.toLowerCase() === text || record.title.toLowerCase().endsWith(`.${text}`)))
    .slice(0, 64).map(entry => candidate(entry, 1, 0, true));
  const exact = new Set(code.map(item => item.hit.id));
  let candidates = code.length;
  if (!words.length || code.length === 64) return { code, candidates };
  const expression = words.map(word => `"${word}"`).join(' OR ');
  for (const { rowid, weight } of corpus.symbols.iterate(expression)) {
    const entry = corpus.entries[rowid]!;
    if (excluded.has(entry.key) || exact.has(entry.record.id)) continue;
    candidates++;
    if (!supported(entry) || !words.some(term => entry.record.terms.includes(term))) continue;
    code.push(candidate(entry, weight / (1 + weight), 0, false));
    if (code.length === 64) break;
  }
  return { code, candidates };
}

export function rank(corpus: Corpus, query: EvidenceQuery, vector: Float32Array,
  similarity: (left: Float32Array, right: Float32Array) => number) {
  const limit = Math.min(20, query.limit ?? 8);
  const filters = constraints(corpus, query);
  const { words, excluded, supported } = filters;
  const docs: Candidate[] = [];
  const { code, candidates } = symbolsFor(corpus, filters);
  let count = candidates;
  for (const entry of corpus.entries) {
    if (!words.length || !entry.vector || excluded.has(entry.key)) continue;
    const semantic = similarity(vector, entry.vector);
    if (!Number.isFinite(semantic) || semantic < 0.5) continue;
    count++;
    const overlap = words.some(term => entry.record.terms.includes(term));
    if (supported(entry) && (overlap || semantic >= 0.65)) docs.push(candidate(entry, Number(overlap), semantic, false));
  }
  docs.sort((a, b) => b.hit.score - a.hit.score || (a.hit.id < b.hit.id ? -1 : 1));
  return { hits: combine(distinct(docs, limit), distinct(code, limit), limit), candidates: count };
}
