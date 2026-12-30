import type { IndexedFile } from './shards.js';
import type { Corpus } from './types.js';

function decode(data: string, dimensions: number) {
  const bytes = Buffer.from(data, 'base64');
  if (bytes.byteLength !== dimensions * Float32Array.BYTES_PER_ELEMENT) throw new Error('INCOMPATIBLE');
  const vector = new Float32Array(dimensions);
  for (let i = 0; i < dimensions; i++) vector[i] = bytes.readFloatLE(i * vector.BYTES_PER_ELEMENT);
  return vector;
}

export function prepareCorpus(files: readonly IndexedFile[], dimensions: number): Corpus {
  const entries: Corpus['entries'][number][] = [];
  const vectors: Float32Array[] = [];
  // The lease charges the serialized tree once. Add decoded buffers, new keys
  // and a conservative allowance for wrappers and array slots, not another
  // copy of each shared file, record or base64 string.
  let bytes = 256;
  for (const { file, records, vectors: encoded } of files) {
    Object.freeze(file);
    bytes += 64;
    for (const [i, record] of records.entries()) {
      Object.freeze(record.terms);
      Object.freeze(record.frequencies);
      Object.freeze(record);
      const duplicateKey = `${file.blob}:${record.start}:${record.end}`;
      const vector = decode(encoded[i]!.data, dimensions);
      bytes += vector.byteLength + Buffer.byteLength(duplicateKey) + 512 + record.terms.length * 48;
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
