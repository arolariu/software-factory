import { setImmediate } from 'node:timers/promises';
import SQLite from 'better-sqlite3';
import { ApiFailure } from '../../core/http/problems.js';
import { sha256Hex } from '../../core/security/digest.js';
import { tokens } from './lexical.js';
import { candidate, linkIndex, neighbors } from './neighbors.js';
import type { IndexedFile } from './shards.js';
import type { Corpus, EmbeddingLease, EvidenceCandidate, EvidenceQuery, EvidenceRecord, RetrievalPolicy } from './types.js';

export const maxCorpusBytes = 80 * 1024 ** 2;
export const defaultRetrievalPolicy: RetrievalPolicy = Object.freeze({
  exact: true, lexical: true, semantic: true, graph: true, perChannel: 64, graphSeeds: 8, graphFanOut: 8,
});

function bounded(value: number, maximum: number) {
  return Number.isInteger(value) && value >= 1 && value <= maximum;
}

export function checkedRetrievalPolicy(input: RetrievalPolicy): RetrievalPolicy {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some(key => !Object.hasOwn(defaultRetrievalPolicy, key))) throw new ApiFailure('INVALID_REQUEST');
  const { exact, lexical, semantic, graph, perChannel, graphSeeds, graphFanOut } = input;
  if (![exact, lexical, semantic, graph].every(value => typeof value === 'boolean') || !(exact || lexical || semantic) ||
      !bounded(perChannel, 64) || !bounded(graphSeeds, 8) || !bounded(graphFanOut, 8)) {
    throw new ApiFailure('INVALID_REQUEST');
  }
  return Object.freeze({ exact, lexical, semantic, graph, perChannel, graphSeeds, graphFanOut });
}

const maxQueryTerms = 128;
const batchSize = 1024;
// BM25 recomputes corpus-wide phrase statistics on every SQLite execution.
const lexicalBatchSize = 4096;

type Observation = EvidenceCandidate['observations'][number];
type Entry = Corpus['entries'][number];

const cosine = Symbol('cosine');

// Only the adapter that supplies the CPU runtime's cosine can opt into its
// batched equivalent. Other encoders keep their own pairwise function.
export function bulkCosine(similarity: EmbeddingLease['similarity']) {
  return Object.assign((a: Float32Array, b: Float32Array) => similarity(a, b), { [cosine]: true });
}

function dot(a: Float32Array, b: Float32Array) {
  let sum = 0;
  for (let i = 0, n = a.length; i < n; i++) sum += a[i]! * b[i]!;
  return sum;
}

async function checkpoint(signal: AbortSignal) {
  await setImmediate();
  signal.throwIfAborted();
}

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

// Finish each statement before yielding. Concurrent borrowers have independent
// keyset cursors, without retaining all matches or a busy SQLite iterator.
function* pages<T extends { idx: number }>(size: number, read: (start: number, limit: number) => T[]) {
  let start = 0;
  for (;;) {
    const rows = read(start, size);
    yield rows;
    if (rows.length < size) return;
    start = rows.at(-1)!.idx + 1;
  }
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
  const named = db.prepare<[string, number, number], { idx: number }>(
    'SELECT idx FROM names WHERE leaf = ? AND idx >= ? ORDER BY idx LIMIT ?');
  const frequency = db.prepare<[string], { doc: number }>('SELECT doc FROM vocabulary WHERE term = ?');
  const lexical = db.prepare<[string, number, number], { idx: number; score: number }>(
    `SELECT rowid - 1 AS idx, -bm25(postings) AS score FROM postings
     WHERE postings MATCH ? AND rowid >= ? ORDER BY rowid LIMIT ?`);
  const pageCount = Number(db.pragma('page_count', { simple: true }));
  const size = Number(db.pragma('page_size', { simple: true }));
  return {
    // Includes the exact-name B-tree, FTS postings and shadow tables, with
    // extra room for page headers, native handles and prepared statements.
    bytes: pageCount * (size + 256) + 64 * 1024,
    named: (key: string) => pages(batchSize, (start, limit) => named.all(key, start, limit)),
    documents: (term: string) => frequency.get(word(term))?.doc ?? 0,
    lexical(terms: readonly string[]) {
      const expression = terms.map(term => `"${word(term)}"`).join(' OR ');
      return pages(lexicalBatchSize, (start, limit) => lexical.all(expression, start + 1, limit));
    },
  };
}

function equivalence(file: IndexedFile['file'], record: EvidenceRecord, data: string) {
  if (record.kind === 'declaration') {
    // Equal sanitized signatures alone do not identify the same overload.
    const duplicateKey = sha256Hex(JSON.stringify([record.kind, record.language, record.declarationKind, record.signature,
      file.blob, record.start, record.end]));
    return { duplicateKey, exclusionKey: duplicateKey };
  }
  // Fail closed on indistinguishable projections:
  // even a slugged heading can have a path fallback, and vectors vary by batch.
  const exclusionKey = sha256Hex(JSON.stringify([record.kind, record.end - record.start, record.terms, record.frequencies]));
  // Candidate grouping needs stronger evidence than an exclusion does.
  const title = record.title === file.path ? null : record.title;
  return { exclusionKey, duplicateKey: sha256Hex(JSON.stringify([exclusionKey, title, data])) };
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
      const { data } = encoded[i]!;
      const { duplicateKey, exclusionKey } = equivalence(file, record, data);
      const vector = decode(data, dimensions);
      bytes += vector.byteLength + textBytes(duplicateKey) + recordBytes(record);
      bytes += 16 + (record.kind === 'section' ? textBytes(exclusionKey) : 0); // extra slot; declarations share the digest
      entries.push(Object.freeze({ file, record, duplicateKey, exclusionKey }));
      vectors.push(vector);
    }
  }
  // Even normalized float32 vectors need their exact double-precision
  // magnitudes. Preserve the CPU runtime's summation and division order for ties.
  let norms = Float64Array.from(vectors, vector => Math.hypot(...vector));
  bytes += 128 + norms.byteLength;
  const db = new SQLite(':memory:');
  try {
    const index = searchIndex(db, entries);
    const graph = linkIndex(files, entries);
    return {
      ...index, entries: Object.freeze(entries), bytes: bytes + index.bytes + graph.bytes,
      lookup: graph.lookup, targets: graph.targets,
      score(i, query, similarity) {
        const vector = vectors[i];
        if (!vector) throw new Error('UNVERIFIED');
        if (typeof similarity === 'function') return similarity(query, vector);
        return dot(query, vector) / (similarity.queryNorm * norms[i]!);
      },
      close() {
        vectors.length = 0;
        norms = new Float64Array();
        graph.close();
        db.close();
      },
    };
  } catch (error) {
    db.close();
    if (error instanceof SQLite.SqliteError && error.code === 'SQLITE_FULL') throw new Error('LIMIT_EXCEEDED');
    throw error;
  }
}

export function checkedExclusions(ids: readonly string[] = []) {
  if (!Array.isArray(ids)) throw new ApiFailure('INVALID_REQUEST');
  const length = ids.length;
  if (length > 256) throw new ApiFailure('INVALID_REQUEST');
  const checked: string[] = [];
  for (let i = 0; i < length; i++) {
    const id = ids[i];
    if (typeof id !== 'string' || id.length !== 64 || !/^[0-9a-f]+$/u.test(id)) throw new ApiFailure('INVALID_REQUEST');
    checked.push(id);
  }
  return checked;
}

export async function exclusions(corpus: Corpus, ids: readonly string[] | undefined, signal: AbortSignal): Promise<ReadonlySet<string>> {
  signal.throwIfAborted();
  const checked = checkedExclusions(ids);
  const blocked = new Set<string>();
  if (!checked.length) return blocked;
  const excluded = new Set(checked);
  for (let i = 0; i < corpus.entries.length; i++) {
    if (i && i % batchSize === 0) await checkpoint(signal);
    const { record, exclusionKey } = corpus.entries[i]!;
    if (excluded.has(record.id) || excluded.has(record.sourceId)) blocked.add(exclusionKey);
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

async function lexicalTerms(corpus: Corpus, text: string, expansion: string, signal: AbortSignal) {
  const original = new Set(tokens(text));
  const expanded = new Set(tokens(expansion));
  const terms = [];
  let lookups = 0;
  for (const term of new Set([...original, ...expanded])) {
    if (++lookups % batchSize === 0) await checkpoint(signal);
    const documents = corpus.documents(term);
    if (documents) terms.push({ term, original: original.has(term), expanded: expanded.has(term), documents });
  }
  // Bound the MATCH expression, favoring original and less common query terms.
  terms.sort((a, b) => Number(b.original) - Number(a.original) || a.documents - b.documents);
  return new Map(terms.slice(0, maxQueryTerms).map(item => [item.term, item]));
}

async function queryFacts(corpus: Corpus, query: EvidenceQuery, signal: AbortSignal) {
  const expansion = query.expanded?.join(' ') ?? '';
  const original = names(query.text);
  const expanded = names(expansion);
  const terms = await lexicalTerms(corpus, query.text, expansion, signal);
  return {
    leaves: new Set([...original.leaves, ...expanded.leaves]),
    terms: [...terms.keys()],
    original, expanded,
    project(hit: EvidenceCandidate): EvidenceCandidate {
      const { record } = corpus.lookup(hit.id)!;
      const matched = record.terms.flatMap((term, i) => {
        const facts = terms.get(term);
        return facts ? [{ ...facts, frequency: record.frequencies[i]! }] : [];
      });
      return {
        ...hit, nameMatch: original.match(record), expandedNameMatch: expanded.match(record),
        lexical: { ...hit.lexical, terms: matched },
      };
    },
  };
}

function channel(channelSize: number) {
  const best: { entry: Entry; score: number }[] = [];
  function precedes(item: typeof best[number], entry: Entry, score: number) {
    return item.score > score || (item.score === score && item.entry.record.id < entry.record.id);
  }
  function offer(entry: Entry, score: number) {
    if (!Number.isFinite(score)) throw new Error('MODEL_UNAVAILABLE');
    if (best.length === channelSize && precedes(best[channelSize - 1]!, entry, score)) return;
    let low = 0, high = best.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (precedes(best[mid]!, entry, score)) low = mid + 1;
      else high = mid;
    }
    best.splice(low, 0, { entry, score });
    if (best.length > channelSize) best.pop();
  }
  return { offer, best };
}

interface ChannelInput {
  corpus: Corpus;
  facts: Awaited<ReturnType<typeof queryFacts>>;
  blocked: ReadonlySet<string>;
  signal: AbortSignal;
  limit: number;
}

interface SemanticInput {
  vector: Float32Array;
  similarity: EmbeddingLease['similarity'];
}

async function exactMatches({ corpus, facts, blocked, signal, limit }: ChannelInput) {
  const exact = channel(limit);
  const strength = { literal: 3, folded: 2, suffix: 1 };
  let work = 0;
  for (const key of facts.leaves) {
    for (const rows of corpus.named(key)) {
      for (const { idx } of rows) {
        const entry = corpus.entries[idx]!;
        if (blocked.has(entry.exclusionKey)) continue;
        const original = facts.original.match(entry.record);
        const expanded = facts.expanded.match(entry.record);
        if (original) exact.offer(entry, strength[original]);
        else if (expanded) exact.offer(entry, strength[expanded] / 4);
      }
      work += rows.length + 1;
      if (work >= batchSize) {
        await checkpoint(signal);
        work = 0;
      }
    }
  }
  return exact.best;
}

async function lexicalMatches({ corpus, facts, blocked, signal, limit }: ChannelInput) {
  const lexical = channel(limit);
  if (facts.terms.length) {
    for (const rows of corpus.lexical(facts.terms)) {
      for (const { idx, score } of rows) {
        const entry = corpus.entries[idx]!;
        if (!blocked.has(entry.exclusionKey)) lexical.offer(entry, score);
      }
      if (rows.length === lexicalBatchSize) await checkpoint(signal);
    }
  }
  return lexical.best;
}

async function semanticMatches({ corpus, blocked, signal, limit }: ChannelInput, { vector, similarity }: SemanticInput) {
  const semantic = channel(limit);
  const scorer = cosine in similarity ? { queryNorm: Math.hypot(...vector) } : similarity;
  for (let i = 0; i < corpus.entries.length; i++) {
    if (i && i % batchSize === 0) await checkpoint(signal);
    signal.throwIfAborted();
    const entry = corpus.entries[i]!;
    if (!blocked.has(entry.exclusionKey)) semantic.offer(entry, corpus.score(i, vector, scorer));
  }
  return semantic.best;
}

export const retrievalChannels = Object.freeze({
  exact: exactMatches, lexical: lexicalMatches, semantic: semanticMatches, graph: neighbors,
});

function mergeNeighbors(seeds: readonly EvidenceCandidate[], related: readonly EvidenceCandidate[], policy: RetrievalPolicy) {
  if (related.length > policy.perChannel) throw new Error('LIMIT_EXCEEDED');
  const hits = new Map(seeds.map(seed => [seed.id, seed]));
  const counts = new Map<string, number>();
  for (const neighbor of related) {
    const [edge] = neighbor.observations;
    if (neighbor.observations.length !== 1 || edge?.channel !== 'graph' || !edge.originId ||
      !seeds.some(seed => seed.id === edge.originId)) throw new Error('UNVERIFIED');
    const count = (counts.get(edge.originId) ?? 0) + 1;
    counts.set(edge.originId, count);
    if (count > policy.graphFanOut || counts.size > policy.graphSeeds) throw new Error('LIMIT_EXCEEDED');
    const hit = hits.get(neighbor.id);
    if (!hit) hits.set(neighbor.id, neighbor);
    else hit.observations = [...hit.observations, edge];
  }
  return [...hits.values()];
}

export async function retrieve(corpus: Corpus, query: EvidenceQuery, signal: AbortSignal,
  { policy = defaultRetrievalPolicy, channels = retrievalChannels, model }: {
    policy?: RetrievalPolicy; channels?: typeof retrievalChannels; model?: SemanticInput;
  }): Promise<readonly EvidenceCandidate[]> {
  signal.throwIfAborted();
  const blocked = await exclusions(corpus, query.excluded, signal);
  const facts = await queryFacts(corpus, query, signal);
  const input = { corpus, facts, blocked, signal, limit: policy.perChannel };
  const observations = new Map<Entry, Observation[]>();
  function collect(name: Observation['channel'], best: ReturnType<typeof channel>['best']) {
    signal.throwIfAborted();
    if (best.length > policy.perChannel) throw new Error('LIMIT_EXCEEDED');
    for (const [i, { entry, score }] of best.entries()) {
      const items = observations.get(entry) ?? [];
      items.push({ channel: name, rank: i + 1, score });
      observations.set(entry, items);
    }
  }
  if (policy.exact) collect('exact', await channels.exact(input));
  if (policy.lexical) collect('lexical', await channels.lexical(input));
  if (policy.semantic) {
    if (!model) throw new Error('MODEL_UNAVAILABLE');
    collect('semantic', await channels.semantic(input, model));
  }
  signal.throwIfAborted();
  const seeds = [...observations].map(([entry, items]) => candidate(corpus, entry, items));
  const related = policy.graph ? channels.graph(corpus, seeds, blocked, signal, policy) : [];
  // Only observations have a relevance order. Group by stable evidence identity.
  return mergeNeighbors(seeds, related, policy).map(facts.project).sort((a, b) => a.id < b.id ? -1 : 1);
}
