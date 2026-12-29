import { parseInformationManifest, type InformationManifestDto } from '../../../shared/slices/repository-information/manifest.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { extractDeclarations } from './declarations.js';
import { extractDocument, referenceKeys } from './documents.js';
import { resolveGraph } from './graph.js';
import { bound, readEligible, selectionDigest, type selectInventory } from './inventory.js';
import { policyVersion } from './policy.js';
import { profileFor } from './profile.js';
import { checkIndexBytes, countsFor, schemaText, validateSnapshot, type IndexedFile } from './shards.js';
import type { AnalyzedFile, BuildResult, SourceFile, SourcePin, SourceReader } from './types.js';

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

function versions(icuVersion = process.versions['icu']) {
  return { policyVersion, chunkerVersion: 3, lexicalVersion: 2, icuVersion, graphVersion: 2,
    parserVersions: { markdown: 4, typescript: 4, tsx: 4, javascript: 1, csharp: 4, python: 2, go: 2, rust: 2, java: 2 } };
}

export function compatible(manifest: Pick<InformationManifestDto, 'indexMetadata'>, icuVersion?: string) {
  const { counts: _counts, shards: _shards, profile: _profile, ...previous } = manifest.indexMetadata;
  return canonicalJson(previous) === canonicalJson(versions(icuVersion));
}

async function extract(input: BuildInput, file: SourceFile, signal: AbortSignal, allowed: (path: string) => boolean) {
  const text = await readEligible(input.reader, input.pin, file, signal);
  if (!text?.trim()) return null;
  const markdown = /\.md$/iu.test(file.path);
  const doc = markdown ? extractDocument(file, text) : await extractDeclarations(file, text);
  if (doc.parseFailed) return 'malformed';
  if (!doc.records.length && (markdown || !doc.links.length)) return null;
  return { file, records: doc.records, links: referenceKeys(doc, allowed) };
}

// Keep import-only files when they lead to approved records, never because of a denied path.
function scoped(entries: AnalyzedFile[], recordBytes: number) {
  const sources = new Map<string, string[]>();
  const targets = new Set<string>();
  for (const { file, links, records } of entries) {
    const id = sha256Hex(file.path);
    if (records.length) targets.add(id);
    else for (const pathId of new Set(links.map(link => link.pathId))) {
      if (!sources.has(pathId)) sources.set(pathId, []);
      sources.get(pathId)!.push(id);
    }
  }
  for (const target of targets) for (const id of sources.get(target) ?? []) targets.add(id);
  let size = recordBytes;
  const approved: AnalyzedFile[] = [];
  for (const { file, records, links } of entries) {
    if (!targets.has(sha256Hex(file.path))) continue;
    const retained = links.filter(link => targets.has(link.pathId));
    size += Buffer.byteLength(canonicalJson(retained));
    checkIndexBytes(size);
    approved.push({ file, records, links: retained });
  }
  return approved;
}

function pack(input: BuildInput, approved: AnalyzedFile[], malformed: number, unchanged: boolean): BuildResult {
  bound('Index shards', 'items', approved.length, 4096);
  const skipped = input.inventory.skipped + input.inventory.files.length - approved.length;
  const graph = resolveGraph(approved);
  const files = approved.map((entry, i) => ({ ...entry, ...graph.entries[i]! }));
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
  const indexMetadata = { ...versions(), profile: profileFor(files),
    counts: countsFor(files, skipped, graph.coverage, malformed), shards };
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
    // Only approved targets survive in a shard. Rediscover potential links when any new path can now qualify.
    const paths = new Set(prior.files.map(entry => entry.file.path));
    const additions = inventory.files.some(file => !paths.has(file.path));
    for (const entry of prior.files) {
      if (!additions || !/\.(?:md|tsx?|[mc]?js|jsx)$/iu.test(entry.file.path)) old.set(entry.file.path, entry);
    }
  }
  return old;
}

export async function buildSnapshot(input: BuildInput, signal: AbortSignal): Promise<BuildResult> {
  const { reader, pin, prior, progress, inventory } = input;
  progress?.('reading', 0, 0);
  signal.throwIfAborted();
  const old = reusable(input);
  const selectedPathIds = new Set(old.size ? inventory.files.map(file => sha256Hex(file.path)) : []);
  const pending = inventory.files.filter(file => old.get(file.path)?.file.blob !== file.blob);
  if (pending.length) await reader.preload?.(pending, signal);
  const entries: AnalyzedFile[] = [];
  let malformed = 0;
  let recordBytes = 0;
  let references = 0;
  for (const [index, file] of inventory.files.entries()) {
    signal.throwIfAborted();
    const existing = old.get(file.path);
    progress?.('extracting', index, inventory.files.length);
    const entry = existing?.file.blob === file.blob
      ? { file, links: existing.links.filter(link => selectedPathIds.has(link.pathId)), records: existing.records }
      : await extract(input, file, signal, inventory.allowed);
    if (!entry || entry === 'malformed') {
      if (entry) malformed++;
      continue;
    }
    // Bound pending links now, but charge publication bytes only after pruning skipped destinations.
    references += entry.links.length;
    bound('References', 'items', references, 262_144);
    if (entry.records.length) {
      recordBytes += Buffer.byteLength(canonicalJson(entry.records));
      checkIndexBytes(recordBytes);
    }
    entries.push(entry);
  }
  signal.throwIfAborted();
  const unchanged = prior?.manifest.repositoryId === pin.repositoryId && prior.manifest.source.ref === pin.ref &&
    prior.manifest.source.commit === pin.commit;
  return pack(input, scoped(entries, recordBytes), malformed, unchanged);
}
