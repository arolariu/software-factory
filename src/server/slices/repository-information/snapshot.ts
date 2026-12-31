import { setImmediate } from 'node:timers/promises';
import { parseInformationManifest, type InformationManifestDto, type StructuralManifestDto } from '../../../shared/slices/repository-information/manifest.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { packIdentities } from './catalog.js';
import { extractors } from './declarations.js';
import { referenceKeys } from './documents.js';
import { resolveGraph } from './graph.js';
import { bound, collectInventory, groupId, readEligible, selectionDigest, selectInventory } from './inventory.js';
import { policyVersion } from './policy.js';
import { profileFor } from './profile.js';
import { checkIndexBytes, countsFor, schemaText, structuralSchemaText, validateSnapshot, validateStructure, type IndexedFile } from './shards.js';
import { encodeFile } from './vectors.js';
import type { AnalyzedFile, BuildResult, InformationDeps, PassageEncoder, SourceFile, SourcePin, SourceReader } from './types.js';

export { validateSnapshot };

interface BuildInput {
  encoder: PassageEncoder | null;
  rebuildStructure?: boolean;
  reproduceGraph5?: boolean;
  reader: SourceReader;
  checkReview?: () => void;
  packs?: InformationDeps['packs'];
  inventory: ReturnType<typeof selectInventory>;
  pin: SourcePin;
  prior: ReturnType<typeof validateSnapshot> | null;
  author: string;
  now: () => Date;
  progress?: (phase: 'reading' | 'extracting' | 'embedding', done: number, total: number) => void;
}

function versions(embedding?: PassageEncoder['descriptor'], icuVersion = process.versions['icu']) {
  return { policyVersion, chunkerVersion: embedding ? 4 : 3, lexicalVersion: 2, icuVersion, graphVersion: embedding ? 6 : 5,
    ...(embedding && { embedding }) };
}

export function compatible(manifest: InformationManifestDto | StructuralManifestDto, descriptor: PassageEncoder['descriptor'],
  mode: 'reuse' | 'rebuild' = 'reuse') {
  const { counts: _counts, shards: _shards, profile: _profile, packs: _packs, prunedReferences: _pruned, ...previous } =
    manifest.indexMetadata;
  const expected = versions(manifest.schemaVersion === 5 ? descriptor : undefined, mode === 'rebuild' ? previous.icuVersion : undefined);
  if (previous.graphVersion === 5) expected.graphVersion = 5;
  if (mode === 'rebuild' && previous.policyVersion === 3) expected.policyVersion = 3;
  return canonicalJson(previous) === canonicalJson(expected);
}

type Extractors = Awaited<ReturnType<typeof extractors>>;
type Entry = AnalyzedFile & Partial<Pick<IndexedFile, 'vectors'>>;

function sameBatch(previous: IndexedFile | undefined, { file, records }: Pick<AnalyzedFile, 'file' | 'records'>) {
  return previous?.file.blob === file.blob && previous.file.size === file.size &&
    previous.records.length === records.length && records.every((record, i) => record.id === previous.records[i]!.id);
}

async function extract(input: BuildInput, file: SourceFile, signal: AbortSignal, adapters: Extractors,
  previous: IndexedFile | undefined, index: number) {
  const { inventory, encoder } = input;
  const text = await readEligible(input.reader, input.pin, file, signal, inventory.catalog);
  if (!text?.trim()) return null;
  const doc = await adapters.forPath(file.path).extract(file, text, signal);
  if (doc.parseFailed) return 'malformed';
  if (!doc.records.length && !doc.links.some(link => link.kind === 'import')) return null;
  const entry: Entry = { file, records: doc.records,
    links: referenceKeys(doc, inventory.allowed, inventory.catalog, !encoder || input.reproduceGraph5) };
  if (encoder) {
    if (sameBatch(previous, doc)) entry.vectors = previous!.vectors;
    else {
      if (doc.records.length) input.progress?.('embedding', index, inventory.files.length);
      entry.vectors = await encodeFile(doc, encoder, signal);
    }
  }
  return entry;
}

// Keep import-only files when they lead to approved records, never because of a denied path.
function scoped(entries: Entry[], recordBytes: number) {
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
  const approved: Entry[] = [];
  for (const entry of entries) {
    const { file, links } = entry;
    if (!targets.has(sha256Hex(file.path))) continue;
    const retained = links.filter(link => targets.has(link.pathId));
    size += Buffer.byteLength(canonicalJson(retained));
    checkIndexBytes(size);
    approved.push({ ...entry, links: retained });
  }
  return approved;
}

function pack(input: BuildInput, approved: Entry[], malformed: number, prunedReferences: number[]) {
  bound('Index shards', 'items', approved.length, 4096);
  const skipped = input.inventory.skipped + input.inventory.files.length - approved.length;
  const graph = resolveGraph(approved);
  const files = approved.map((entry, i) => ({ ...entry, ...graph.entries[i]! }));
  const schema = input.encoder ? schemaText : structuralSchemaText;
  const tree = new Map([['schema.json', schema.forRef(input.pin.ref)]]);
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
  const { packs, groups } = input.inventory;
  const facts = countsFor(files, skipped, graph.coverage, malformed);
  const profile = profileFor(files, packs);
  const counts = input.encoder ? { ...facts, vectors: { sections: profile.passages - facts.symbols, symbols: facts.symbols } } : facts;
  const indexMetadata = { ...versions(input.encoder?.descriptor), packs: packIdentities(packs), profile,
    ...(input.reproduceGraph5 && { graphVersion: 5 }),
    ...(prunedReferences.some(Boolean) && { prunedReferences }),
    counts, shards };
  const candidate = {
    schemaVersion: input.encoder ? 5 : 4, repositoryId: input.pin.repositoryId, selectionDigest: selectionDigest(groups),
    source: { ref: input.pin.ref, commit: input.pin.commit },
    lastIndexedAt: input.now().toISOString(), lastIndexedBy: { name: input.author }, indexMetadata,
  };
  return { tree, candidate };
}

// Reconstruct omissions from the pinned listing, never a persisted list of rejected paths.
async function previousInputs({ pin, reader, inventory }: BuildInput, prior: ReturnType<typeof validateSnapshot>,
  signal: AbortSignal) {
  const { source, indexMetadata: { counts } } = prior.manifest;
  const published = prior.files.map(entry => entry.file);
  if (!counts.skipped) return published;
  if (source.commit === pin.commit) {
    if (counts.skipped !== inventory.skipped + inventory.files.length - published.length) return null;
    return inventory.files;
  }
  try {
    const historical = await collectInventory(reader, { ...pin, ...source }, signal, inventory.catalog);
    const approved = new Set(inventory.groups);
    const positions = historical.groups.filter(group => approved.has(groupId(group))).map(group => group.position);
    return selectInventory(historical, positions).files;
  } catch (error) {
    signal.throwIfAborted();
    // A rewritten history can make the old revision unreachable. Rebuild only from the reviewed tip.
    if (error instanceof Error && ['SOURCE_CHANGED', 'LOCAL_GIT_UNAVAILABLE'].includes(error.message)) return null;
    throw error;
  }
}

function compatiblePrior({ prior, pin, inventory, encoder }: BuildInput) {
  return encoder && prior && prior.manifest.repositoryId === pin.repositoryId && prior.manifest.source.ref === pin.ref &&
    compatible(prior.manifest, encoder.descriptor) && prior.manifest.selectionDigest === selectionDigest(inventory.groups) &&
    canonicalJson(prior.manifest.indexMetadata.packs) === canonicalJson(packIdentities(inventory.packs)) ? prior : null;
}

async function reusable(input: BuildInput, signal: AbortSignal) {
  const { inventory } = input;
  const prior = compatiblePrior(input);
  const published = new Map(prior?.files.map(entry => [entry.file.path, entry]));
  const clean = { old: new Map<string, IndexedFile>(), published, omitted: new Set<string>(), pruned: new Map<string, number>(), malformed: 0 };
  if (!prior || input.rebuildStructure || prior.manifest.indexMetadata.graphVersion === 5) return clean;
  const old = published;
  if (inventory.files.every(file => old.has(file.path))) return { ...clean, old };
  const previous = await previousInputs(input, prior, signal);
  if (!previous) return clean;
  const { prunedReferences, counts } = prior.manifest.indexMetadata;
  if (prunedReferences && prunedReferences.length !== previous.length) return clean;
  const paths = new Map(previous.map(file => [file.path, file.blob]));
  if (prior.files.some(({ file }) => paths.get(file.path) !== file.blob)) return clean;
  const current = new Map(inventory.files.map(file => [file.path, file.blob]));
  // A former omission can become a target, or supply an intermediate export, even with no prior shard.
  const missing = previous.filter(file => !old.has(file.path));
  if (inventory.files.some(file => !paths.has(file.path)) ||
    missing.some(file => current.get(file.path) !== file.blob)) return clean;
  const omitted = new Set(missing.map(file => file.path));
  const pruned = new Map<string, number>();
  for (const [i, count] of prunedReferences?.entries() ?? []) {
    const { path, blob } = previous[i]!;
    if (count && current.get(path) === blob) pruned.set(path, count);
  }
  return { old, published, omitted, pruned, malformed: counts.coverage.malformed };
}

function reuse({ file, records, links, vectors }: IndexedFile, selected: Set<string>) {
  return { file, records, vectors, links: links.filter(link => selected.has(link.pathId)) };
}

// Persist only counts in approved inventory order. A pruned destination has no stored name or digest.
function referenceBudget(pruned: Map<string, number>) {
  const charges = new Map<string, number>();
  let total = 0;
  return {
    charge(path: string, links: number) {
      const count = links + (pruned.get(path) ?? 0);
      bound('References', 'items', count, 4096);
      total += count;
      bound('References', 'items', total, 262_144);
      charges.set(path, count);
    },
    remaining(files: SourceFile[], approved: AnalyzedFile[]) {
      for (const { file, links } of approved) charges.set(file.path, charges.get(file.path)! - links.length);
      return files.map(file => charges.get(file.path) ?? 0);
    },
  };
}

async function assemble(input: BuildInput, signal: AbortSignal, adapters: Extractors) {
  const { reader, progress, inventory } = input;
  const reusePlan = await reusable(input, signal);
  const { old, omitted } = reusePlan;
  const selectedPathIds = new Set(old.size ? inventory.files.map(file => sha256Hex(file.path)) : []);
  const pending = inventory.files.filter(file => !omitted.has(file.path) && old.get(file.path)?.file.blob !== file.blob);
  input.checkReview?.();
  if (pending.length && reader.preload) {
    await reader.preload(pending, signal);
    input.checkReview?.();
  }
  const entries: Entry[] = [];
  let malformed = reusePlan.malformed;
  let recordBytes = 0;
  const budget = referenceBudget(reusePlan.pruned);
  let lastYield = performance.now();
  for (const [index, file] of inventory.files.entries()) {
    progress?.('extracting', index, inventory.files.length);
    // Batched reads and reused entries may never return control to HTTP on their own.
    if (performance.now() - lastYield >= 16) {
      await setImmediate();
      lastYield = performance.now();
    }
    signal.throwIfAborted();
    const existing = old.get(file.path);
    if (omitted.has(file.path)) {
      budget.charge(file.path, 0);
      continue;
    }
    const entry = existing?.file.blob === file.blob
      ? reuse(existing, selectedPathIds) : await extract(input, file, signal, adapters, reusePlan.published.get(file.path), index);
    if (!entry || entry === 'malformed') {
      if (entry) malformed++;
      continue;
    }
    // Bound pending links now, but charge publication bytes only after pruning skipped destinations.
    budget.charge(file.path, entry.links.length);
    if (entry.records.length) {
      recordBytes += Buffer.byteLength(canonicalJson(entry.records));
      if (entry.vectors) recordBytes += Buffer.byteLength(canonicalJson(entry.vectors));
      checkIndexBytes(recordBytes);
    }
    entries.push(entry);
  }
  signal.throwIfAborted();
  const approved = scoped(entries, recordBytes);
  return pack(input, approved, malformed, budget.remaining(inventory.files, approved));
}

async function prepare(input: BuildInput, signal: AbortSignal) {
  input.progress?.('reading', 0, 0);
  signal.throwIfAborted();
  const adapters = await extractors(input.inventory.packs, input.packs, signal, input.encoder?.budget ?? null);
  try {
    input.checkReview?.();
    return await assemble(input, signal, adapters);
  } finally {
    adapters.release();
  }
}

export async function reproduceStructure(input: Omit<BuildInput, 'prior' | 'encoder'>, signal: AbortSignal) {
  const { tree, candidate } = await prepare({ ...input, prior: null, encoder: null }, signal);
  tree.set('manifest.json', canonicalJson(candidate));
  validateStructure(tree, input.inventory.catalog);
  return tree;
}

export async function buildSnapshot(input: BuildInput & { encoder: PassageEncoder }, signal: AbortSignal): Promise<BuildResult> {
  const { tree, candidate } = await prepare(input, signal);
  const previous = input.prior?.manifest;
  const noOp = previous?.repositoryId === input.pin.repositoryId && previous.source.ref === input.pin.ref &&
    previous.source.commit === input.pin.commit && previous.selectionDigest === candidate.selectionDigest &&
    canonicalJson(candidate.indexMetadata) === canonicalJson(previous.indexMetadata);
  const manifest = noOp ? previous : parseInformationManifest(candidate, packIdentities(input.inventory.catalog));
  tree.set('manifest.json', canonicalJson(manifest));
  const { files } = validateSnapshot(tree, input.inventory.catalog);
  return { kind: noOp ? 'unchanged' : 'prepared', tree, manifest, files };
}
