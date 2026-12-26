import { parseInformationManifest } from '../../../shared/slices/repository-information/manifest.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { extractDeclarations } from './declarations.js';
import { extractDocument, referenceKeys, resolveReferences } from './documents.js';
import { collectInventory, readEligible } from './inventory.js';
import { policyVersion } from './policy.js';
import { countsFor, schemaText, validateSnapshot, type IndexedFile } from './shards.js';
import type { EmbeddingModel, SourceFile, SourcePin, SourceReader } from './types.js';

export { validateSnapshot };

interface BuildInput {
  reader: SourceReader;
  pin: SourcePin;
  prior: ReturnType<typeof validateSnapshot> | null;
  author: string;
  model: EmbeddingModel;
  now: () => Date;
  progress?: (phase: 'reading' | 'extracting' | 'embedding', done: number, total: number) => void;
}

export function versions(model: EmbeddingModel) {
  return {
    policyVersion, chunkerVersion: 1, rankingVersion: 1,
    parserVersions: { markdown: 1, typescript: 1, csharp: 1 },
    embedding: model.descriptor,
  };
}

function canReuse({ prior, pin, model }: BuildInput) {
  if (!prior || prior.manifest.repositoryId !== pin.repositoryId || prior.manifest.source.ref !== pin.ref) return false;
  const { counts: _counts, shards: _shards, ...previous } = prior.manifest.indexMetadata;
  return canonicalJson(previous) === canonicalJson(versions(model));
}

async function extract(input: BuildInput, file: SourceFile, signal: AbortSignal, index: number, total: number) {
  const text = await readEligible(input.reader, input.pin, file, signal);
  if (!text?.trim()) return null;
  const doc = /\.md$/iu.test(file.path) ? extractDocument(file, text) : await extractDeclarations(file, text);
  if (doc.parseFailed || !doc.records.length) return null;
  if (doc.inputs.length > 4096) throw new Error('LIMIT_EXCEEDED');
  input.progress?.('embedding', index, total);
  const vectors: string[] = [];
  for (let i = 0; i < doc.inputs.length; i += 64) {
    const batch = await input.model.embed(doc.inputs.slice(i, i + 64), signal);
    for (const vector of batch) {
      const bytes = Buffer.alloc(vector.length * 4);
      vector.forEach((n, j) => bytes.writeFloatLE(n, j * 4));
      vectors.push(bytes.toString('base64'));
    }
  }
  return { file, records: doc.records, vectors, links: referenceKeys(doc) };
}

function pack(input: BuildInput, files: IndexedFile[], skipped: number, unchanged: boolean) {
  const tree = new Map([['schema.json', schemaText]]);
  const shards = files.map((file, index) => {
    const path = `records/${String(index).padStart(4, '0')}.json`;
    const text = canonicalJson(file);
    tree.set(path, text);
    return { path, kind: 'records', bytes: Buffer.byteLength(text), digest: sha256Hex(text) };
  });
  const indexMetadata = { ...versions(input.model), counts: countsFor(files, skipped), shards };
  const previous = input.prior?.manifest;
  const noOp = unchanged && previous && canonicalJson(indexMetadata) === canonicalJson(previous.indexMetadata);
  const manifest = noOp ? previous : parseInformationManifest({
    schemaVersion: 1, repositoryId: input.pin.repositoryId,
    source: { ref: input.pin.ref, commit: input.pin.commit },
    lastIndexedAt: input.now().toISOString(), lastIndexedBy: { name: input.author }, indexMetadata,
  });
  tree.set('manifest.json', canonicalJson(manifest));
  validateSnapshot(tree);
  return { kind: noOp ? 'unchanged' as const : 'prepared' as const, tree, manifest };
}

export async function buildSnapshot(input: BuildInput, signal: AbortSignal) {
  const { reader, pin, prior, progress } = input;
  progress?.('reading', 0, 0);
  const inventory = await collectInventory(reader, pin, signal);
  const old = new Map(canReuse(input) ? prior?.files.map(f => [f.file.path, f]) : []);
  const entries = [];
  let skipped = inventory.skipped;
  let size = 0;
  for (const [index, file] of inventory.files.entries()) {
    signal.throwIfAborted();
    const existing = old.get(file.path);
    progress?.('extracting', index, inventory.files.length);
    const entry = existing?.file.blob === file.blob ? existing : await extract(input, file, signal, index, inventory.files.length);
    if (!entry) {
      skipped++;
      continue;
    }
    size += Buffer.byteLength(canonicalJson(entry));
    if (size > 64 * 1024 * 1024) throw new Error('LIMIT_EXCEEDED');
    entries.push(entry);
  }
  signal.throwIfAborted();
  const graph = resolveReferences(entries);
  const files = entries.map((entry, i) => ({ ...entry, ...graph[i]! }));
  return pack(input, files, skipped, prior?.manifest.source.commit === pin.commit);
}
