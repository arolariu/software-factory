import type { IndexedFile } from './shards.js';
import type { Corpus, EvidenceRecord } from './types.js';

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

export function prepareCorpus(files: readonly IndexedFile[], dimensions: number): Corpus {
  const entries: Corpus['entries'][number][] = [];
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
  return {
    entries: Object.freeze(entries), bytes,
    score(index, query, similarity) {
      const vector = vectors[index];
      if (!vector) throw new Error('UNVERIFIED');
      return similarity(query, vector);
    },
    close() { vectors.length = 0; },
  };
}
