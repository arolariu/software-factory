import { isFloat32Array } from 'node:util/types';
import { bound } from '../../../shared/slices/repository-information/limits.js';
import type { IndexedFile } from './shards.js';
import type { ExtractedFile, PassageEncoder } from './types.js';

function unitVector(bytes: Buffer) {
  let squared = 0;
  for (let j = 0; j < bytes.length; j += 4) squared += bytes.readFloatLE(j) ** 2;
  return Number.isFinite(squared) && Math.abs(Math.sqrt(squared) - 1) <= 1e-5;
}

export function checkVectors({ vectors, records }: IndexedFile, dimensions: number, seen: Set<string>) {
  if (vectors.length !== records.length) throw new Error('Missing evidence vector');
  for (const [i, { id, data }] of vectors.entries()) {
    if (id !== records[i]!.id || seen.has(id)) throw new Error('Invalid vector mapping');
    seen.add(id);
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length !== dimensions * 4 || bytes.toString('base64') !== data) throw new Error('Invalid vector length');
    if (!unitVector(bytes)) throw new Error('Invalid vector norm');
  }
}

function signature(record: ExtractedFile['records'][number], encoder: PassageEncoder) {
  if (record.kind !== 'declaration') throw new Error('Missing masked passage');
  bound('Declaration signature', 'tokens', encoder.budget.countTokens(record.signature), encoder.budget.maxTokens);
  return record.signature;
}

export async function encodeFile(doc: ExtractedFile & { passages?: string[] }, encoder: PassageEncoder, signal: AbortSignal) {
  const vectors: IndexedFile['vectors'] = [];
  const inputs = doc.passages ?? doc.records.map(record => signature(record, encoder));
  for (let start = 0; start < inputs.length; start += 64) {
    signal.throwIfAborted();
    const batch = inputs.slice(start, start + 64);
    const output = await encoder.encode(batch, signal);
    signal.throwIfAborted();
    if (output.length !== batch.length) throw new Error('MODEL_UNAVAILABLE');
    for (const vector of output) {
      if (!isFloat32Array(vector) || vector.length !== encoder.descriptor.dimensions) throw new Error('MODEL_UNAVAILABLE');
      const bytes = Buffer.allocUnsafe(vector.byteLength);
      for (let i = 0; i < vector.length; i++) bytes.writeFloatLE(vector[i]!, i * 4);
      if (!unitVector(bytes)) throw new Error('MODEL_UNAVAILABLE');
      vectors.push({ id: doc.records[vectors.length]!.id, data: bytes.toString('base64') });
    }
  }
  return vectors;
}
