import { parseInformationManifest, type InformationManifestDto } from '../../../shared/slices/repository-information/manifest.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { extractDeclarations } from './declarations.js';
import { extractDocument, referenceKeys, resolveReferences } from './documents.js';
import { bound, readEligible, selectionDigest, type selectInventory } from './inventory.js';
import { policyVersion } from './policy.js';
import { checkIndexBytes, countsFor, schemaText, validateSnapshot, type IndexedFile } from './shards.js';
import type { BuildResult, SourceFile, SourcePin, SourceReader } from './types.js';

export { validateSnapshot };

interface BuildInput {
  reader: SourceReader;
  inventory: ReturnType<typeof selectInventory>;
  pin: SourcePin;
  prior: ReturnType<typeof validateSnapshot> | null;
  author: string;
  now: () => Date;
  progress?: (phase: 'reading' | 'extracting', done: number, total: number) => void;
}

function versions(markdown = 3) {
  return { policyVersion, chunkerVersion: 2, parserVersions: { markdown, typescript: 2, csharp: 2 } };
}

export function compatible(manifest: Pick<InformationManifestDto, 'indexMetadata'>, policy = policyVersion, markdown?: number) {
  const { counts: _counts, shards: _shards, ...previous } = manifest.indexMetadata;
  return canonicalJson(previous) === canonicalJson({ ...versions(markdown), policyVersion: policy });
}

async function extract(input: BuildInput, file: SourceFile, signal: AbortSignal, allowed: (path: string) => boolean) {
  const text = await readEligible(input.reader, input.pin, file, signal);
  if (!text?.trim()) return null;
  const markdown = /\.md$/iu.test(file.path);
  const doc = markdown ? extractDocument(file, text) : await extractDeclarations(file, text);
  if (doc.parseFailed || !doc.records.length) return null;
  bound(markdown ? 'Section records' : 'Declarations', 'items', doc.records.length, 4096);
  return { file, records: doc.records, links: referenceKeys(doc, allowed) };
}

function pack(input: BuildInput, files: IndexedFile[], skipped: number, unchanged: boolean): BuildResult {
  bound('Index shards', 'items', files.length, 4096);
  const tree = new Map([['schema.json', schemaText]]);
  let total = 0;
  const shards = files.map((file, index) => {
    const path = `records/${String(index).padStart(4, '0')}.json`;
    const text = canonicalJson(file);
    const bytes = Buffer.byteLength(text);
    bound('Index shard', 'bytes', bytes, 4 * 1024 ** 2);
    total += bytes;
    checkIndexBytes(total);
    tree.set(path, text);
    return { path, kind: 'records', bytes, digest: sha256Hex(text) };
  });
  const indexMetadata = { ...versions(), counts: countsFor(files, skipped), shards };
  const previous = input.prior?.manifest;
  const digest = selectionDigest(input.inventory.groups);
  const noOp = unchanged && previous?.selectionDigest === digest && canonicalJson(indexMetadata) === canonicalJson(previous.indexMetadata);
  const manifest = noOp ? previous : parseInformationManifest({
    schemaVersion: 2, repositoryId: input.pin.repositoryId, selectionDigest: digest,
    source: { ref: input.pin.ref, commit: input.pin.commit },
    lastIndexedAt: input.now().toISOString(), lastIndexedBy: { name: input.author }, indexMetadata,
  });
  tree.set('manifest.json', canonicalJson(manifest));
  validateSnapshot(tree);
  return { kind: noOp ? 'unchanged' : 'prepared', tree, manifest };
}

function reusable({ prior, pin, inventory }: BuildInput) {
  const old = new Map<string, IndexedFile>();
  if (prior && prior.manifest.repositoryId === pin.repositoryId && prior.manifest.source.ref === pin.ref &&
      compatible(prior.manifest)) {
    // A different selection can add or remove links even at the same revision.
    const sameSelection = prior.manifest.source.commit === pin.commit && prior.files.length === inventory.files.length &&
      prior.files.every((entry, i) => entry.file.path === inventory.files[i]!.path && entry.file.blob === inventory.files[i]!.blob);
    for (const entry of prior.files) {
      if (sameSelection || !/\.md$/iu.test(entry.file.path)) old.set(entry.file.path, entry);
    }
  }
  return old;
}

export async function buildSnapshot(input: BuildInput, signal: AbortSignal): Promise<BuildResult> {
  const { reader, pin, prior, progress, inventory } = input;
  progress?.('reading', 0, 0);
  signal.throwIfAborted();
  const old = reusable(input);
  const pending = inventory.files.filter(file => old.get(file.path)?.file.blob !== file.blob);
  if (pending.length) await reader.preload?.(pending, signal);
  const entries = [];
  let skipped = inventory.skipped;
  let size = 0;
  for (const [index, file] of inventory.files.entries()) {
    signal.throwIfAborted();
    const existing = old.get(file.path);
    progress?.('extracting', index, inventory.files.length);
    const entry = existing?.file.blob === file.blob ? existing : await extract(input, file, signal, inventory.allowed);
    if (!entry) {
      skipped++;
      continue;
    }
    size += Buffer.byteLength(canonicalJson(entry));
    checkIndexBytes(size);
    entries.push(entry);
  }
  signal.throwIfAborted();
  // A selected target that yielded no shard must not leave a path ID in a reusable graph.
  const targets = new Set(entries.map(entry => sha256Hex(entry.file.path)));
  for (const entry of entries) entry.links = entry.links.filter(link => targets.has(link.pathId));
  const graph = resolveReferences(entries);
  const files = entries.map((entry, i) => ({ ...entry, ...graph[i]! }));
  const unchanged = prior?.manifest.repositoryId === pin.repositoryId && prior.manifest.source.ref === pin.ref &&
    prior.manifest.source.commit === pin.commit;
  return pack(input, files, skipped, unchanged);
}
