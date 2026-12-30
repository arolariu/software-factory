import SQLite from 'better-sqlite3';
import { tokens } from './lexical.js';
import type { IndexedFile } from './shards.js';
import type { Corpus, EmbeddingModel, EvidenceCandidate, EvidenceQuery, EvidenceRecord } from './types.js';

export const maxCorpusBytes = 80 * 1024 ** 2;
const channelSize = 64;
const maxQueryTerms = 128;

type Observation = EvidenceCandidate['observations'][number];
type Entry = Corpus['entries'][number];

function decode(data: string, dimensions: number) {
  const bytes = Buffer.from(data, 'base64');
  if (bytes.byteLength !== dimensions * Float32Array.BYTES_PER_ELEMENT) throw new Error('INCOMPATIBLE');
  const vector = new Float32Array(dimensions);
  for (let i = 0; i < dimensions; i++) vector[i] = bytes.readFloatLE(i * vector.BYTES_PER_ELEMENT);
  return vector;
}

// Allow for a string header and UTF-16 storage even for ASCII-only text.
function textBytes(text: string) {
  return 32 + 2 * text.length;
}

function recordBytes(record: EvidenceRecord) {
  // Entry, record, two arrays, vector and backing-store wrappers and slots.
  let bytes = 640;
  for (const value of Object.values(record)) if (typeof value === 'string') bytes += textBytes(value);
  for (const term of record.terms) bytes += textBytes(term) + 16; // term and frequency slots
  return bytes;
}

function fold(name: string) {
  return name.normalize('NFKC').toLowerCase();
}

function leaf(name: string) {
  return fold(name.slice(name.lastIndexOf('.') + 1));
}

// Encode each checked token as one opaque FTS word. SQLite must not split
// identifiers, strip diacritics, or introduce its own case-folded aliases.
function word(term: string) {
  return Buffer.from(term).toString('hex');
}

function postings(record: EvidenceRecord, remaining: number) {
  const words = record.terms.map(word);
  const length = words.reduce((n, term, i) => n + (term.length + 1) * record.frequencies[i]!, 0);
  // Check both limits before repeating anything, even on a digest-verified tree.
  if (length > 256 * 1024 || length > remaining) throw new Error('LIMIT_EXCEEDED');
  return words.map((term, i) => `${term} `.repeat(record.frequencies[i]!)).join('');
}

function searchIndex(db: SQLite.Database, entries: readonly Entry[]) {
  db.pragma('temp_store = MEMORY');
  db.pragma('page_size = 4096');
  db.pragma(`max_page_count = ${maxCorpusBytes / 4096}`);
  db.exec(`
    CREATE TABLE names (leaf TEXT, idx INTEGER, PRIMARY KEY (leaf, idx)) WITHOUT ROWID;
    CREATE VIRTUAL TABLE postings USING fts5(terms, content='');
    CREATE VIRTUAL TABLE vocabulary USING fts5vocab(postings, 'row');
  `);
  const insertName = db.prepare('INSERT INTO names(leaf, idx) VALUES (?, ?)');
  const insert = db.prepare('INSERT INTO postings(rowid, terms) VALUES (?, ?)');
  db.transaction(() => {
    let remaining = maxCorpusBytes;
    for (const [i, { record }] of entries.entries()) {
      if (record.kind === 'declaration') insertName.run(leaf(record.title), i);
      const text = postings(record, remaining);
      remaining -= text.length;
      insert.run(i + 1, text);
    }
  })();
  const named = db.prepare<[string], { idx: number }>('SELECT idx FROM names WHERE leaf = ?');
  const frequency = db.prepare<[string], { doc: number }>('SELECT doc FROM vocabulary WHERE term = ?');
  const lexical = db.prepare<[string], { idx: number; score: number }>(
    'SELECT rowid - 1 AS idx, -bm25(postings) AS score FROM postings WHERE postings MATCH ?');
  const pages = Number(db.pragma('page_count', { simple: true }));
  const size = Number(db.pragma('page_size', { simple: true }));
  return {
    // Includes the exact-name B-tree, FTS postings and shadow tables, with
    // extra room for page headers, native handles and prepared statements.
    bytes: pages * (size + 256) + 64 * 1024,
    named: (key: string) => named.iterate(key),
    documents: (term: string) => frequency.get(word(term))?.doc ?? 0,
    lexical: (terms: readonly string[]) => lexical.iterate(terms.map(term => `"${word(term)}"`).join(' OR ')),
  };
}

export function prepareCorpus(files: readonly IndexedFile[], dimensions: number): Corpus {
  const entries: Entry[] = [];
  const vectors: Float32Array[] = [];
  // Only these projections survive hydration, not the tree or base64 vectors.
  let bytes = 1024;
  for (const { file, records, vectors: encoded } of files) {
    if (!records.length) continue;
    Object.freeze(file);
    bytes += 96 + textBytes(file.path) + textBytes(file.blob);
    for (const [i, record] of records.entries()) {
      Object.freeze(record.terms);
      Object.freeze(record.frequencies);
      Object.freeze(record);
      const duplicateKey = `${file.blob}:${record.start}:${record.end}`;
      const vector = decode(encoded[i]!.data, dimensions);
      bytes += vector.byteLength + textBytes(duplicateKey) + recordBytes(record);
      entries.push(Object.freeze({ file, record, duplicateKey }));
      vectors.push(vector);
    }
  }
  const db = new SQLite(':memory:');
  try {
    const index = searchIndex(db, entries);
    return {
      ...index, entries: Object.freeze(entries), bytes: bytes + index.bytes,
      score(i, query, similarity) {
        const vector = vectors[i];
        if (!vector) throw new Error('UNVERIFIED');
        return similarity(query, vector);
      },
      close() {
        vectors.length = 0;
        db.close();
      },
    };
  } catch (error) {
    db.close();
    if (error instanceof SQLite.SqliteError && error.code === 'SQLITE_FULL') throw new Error('LIMIT_EXCEEDED');
    throw error;
  }
}

export function exclusions(corpus: Corpus, ids?: readonly string[]): ReadonlySet<string> {
  const blocked = new Set<string>();
  if (!ids?.length) return blocked;
  const excluded = new Set(ids);
  for (const { record, duplicateKey } of corpus.entries) {
    if (excluded.has(record.id) || excluded.has(record.sourceId)) blocked.add(duplicateKey);
  }
  return blocked;
}

function names(text: string) {
  const literal = new Set(text.match(/[\p{L}\p{M}\p{N}_$]+(?:\.[\p{L}\p{M}\p{N}_$]+)*/gu));
  const folded = new Set([...literal].map(fold));
  return {
    leaves: [...literal].map(leaf),
    match(record: EvidenceRecord): EvidenceCandidate['nameMatch'] {
      if (record.kind !== 'declaration') return null;
      const { title } = record;
      if (literal.has(title)) return 'literal';
      if (folded.has(fold(title))) return 'folded';
      for (let i = title.indexOf('.'); i >= 0; i = title.indexOf('.', i + 1)) {
        if (folded.has(fold(title.slice(i + 1)))) return 'suffix';
      }
      return null;
    },
  };
}

function lexicalTerms(corpus: Corpus, text: string, expansion: string) {
  const original = new Set(tokens(text));
  const expanded = new Set(tokens(expansion));
  const terms = [...new Set([...original, ...expanded])].map(term => ({
    term, original: original.has(term), expanded: expanded.has(term), documents: corpus.documents(term),
  })).filter(term => term.documents);
  // Bound the MATCH expression, favoring original and less common query terms.
  terms.sort((a, b) => Number(b.original) - Number(a.original) || a.documents - b.documents);
  return new Map(terms.slice(0, maxQueryTerms).map(item => [item.term, item]));
}

function queryFacts(corpus: Corpus, query: EvidenceQuery) {
  const expansion = query.expanded?.join(' ') ?? '';
  const original = names(query.text);
  const expanded = names(expansion);
  const terms = lexicalTerms(corpus, query.text, expansion);
  return {
    leaves: new Set([...original.leaves, ...expanded.leaves]),
    terms: [...terms.keys()],
    original, expanded,
    candidate({ file, record, duplicateKey }: Entry, observations: readonly Observation[]): EvidenceCandidate {
      const { id, sourceId, kind, title, start, end, length } = record;
      const matched = record.terms.flatMap((term, i) => {
        const facts = terms.get(term);
        return facts ? [{ ...facts, frequency: record.frequencies[i]! }] : [];
      });
      return {
        id, sourceId, kind, title, start, end, path: file.path, duplicateKey,
        ...(record.kind === 'declaration' && { signature: record.signature }),
        nameMatch: original.match(record), expandedNameMatch: expanded.match(record),
        lexical: { length, documents: corpus.entries.length, terms: matched }, observations,
      };
    },
  };
}

function channel() {
  const best: { entry: Entry; score: number }[] = [];
  function offer(entry: Entry, score: number) {
    if (!Number.isFinite(score)) throw new Error('MODEL_UNAVAILABLE');
    let low = 0, high = best.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const item = best[mid]!;
      if (item.score > score || (item.score === score && item.entry.record.id < entry.record.id)) low = mid + 1;
      else high = mid;
    }
    if (low === channelSize) return;
    best.splice(low, 0, { entry, score });
    if (best.length > channelSize) best.pop();
  }
  return { offer, best };
}

function exactMatches(corpus: Corpus, facts: ReturnType<typeof queryFacts>, blocked: ReadonlySet<string>, signal: AbortSignal) {
  const exact = channel();
  const strength = { literal: 3, folded: 2, suffix: 1 };
  for (const key of facts.leaves) {
    for (const { idx } of corpus.named(key)) {
      signal.throwIfAborted();
      const entry = corpus.entries[idx]!;
      if (blocked.has(entry.duplicateKey)) continue;
      const original = facts.original.match(entry.record);
      const expanded = facts.expanded.match(entry.record);
      if (original) exact.offer(entry, strength[original]);
      else if (expanded) exact.offer(entry, strength[expanded] / 4);
    }
  }
  return exact.best;
}

export function retrieve(corpus: Corpus, query: EvidenceQuery, vector: Float32Array, similarity: EmbeddingModel['similarity'],
  signal: AbortSignal): readonly EvidenceCandidate[] {
  signal.throwIfAborted();
  const blocked = exclusions(corpus, query.excluded);
  const facts = queryFacts(corpus, query);
  const exact = exactMatches(corpus, facts, blocked, signal);
  const lexical = channel(), semantic = channel();
  if (facts.terms.length) {
    for (const { idx, score } of corpus.lexical(facts.terms)) {
      signal.throwIfAborted();
      const entry = corpus.entries[idx]!;
      if (!blocked.has(entry.duplicateKey)) lexical.offer(entry, score);
    }
  }
  for (const [i, entry] of corpus.entries.entries()) {
    signal.throwIfAborted();
    if (!blocked.has(entry.duplicateKey)) semantic.offer(entry, corpus.score(i, vector, similarity));
  }

  const observations = new Map<Entry, Observation[]>();
  function collect(name: Observation['channel'], best: typeof exact) {
    for (const [i, { entry, score }] of best.entries()) {
      const items = observations.get(entry) ?? [];
      items.push({ channel: name, rank: i + 1, score });
      observations.set(entry, items);
    }
  }
  collect('exact', exact);
  collect('lexical', lexical.best);
  collect('semantic', semantic.best);
  // Only observations have a relevance order. Group by stable evidence identity.
  return [...observations].map(([entry, items]) => facts.candidate(entry, items)).sort((a, b) => a.id < b.id ? -1 : 1);
}
