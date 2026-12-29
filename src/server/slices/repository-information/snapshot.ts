import { posix } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { parseInformationManifest, type InformationManifestDto } from '../../../shared/slices/repository-information/manifest.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { csharpVersion, dotnetVersion, resolveCsharp } from './csharp-resolution.js';
import { extractDeclarations } from './declarations.js';
import { extractDocument, referenceKeys } from './documents.js';
import { resolveGraph } from './graph.js';
import { bound, collectInventory, groupId, readEligible, selectionDigest, selectInventory } from './inventory.js';
import { compilerFor, policyVersion } from './policy.js';
import { profileFor } from './profile.js';
import { checkIndexBytes, countsFor, schemaText, validateSnapshot, type checkStructuralHead, type IndexedFile } from './shards.js';
import { resolveTypescript, typescriptVersion } from './typescript-resolution.js';
import { encodeFile } from './vectors.js';
import type { AnalyzedFile, ApprovedUnit, BuildResult, PassageEncoder, SourceFile, SourcePin, SourceReader } from './types.js';

export { validateSnapshot };

interface BuildInput {
  encoder: PassageEncoder;
  reader: SourceReader;
  inventory: ReturnType<typeof selectInventory>;
  pin: SourcePin;
  prior: ReturnType<typeof validateSnapshot> | null;
  rebuildStructure?: boolean;
  author: string;
  now: () => Date;
  progress?: (phase: 'reading' | 'extracting' | 'embedding', done: number, total: number) => void;
}

type EnrichedFile = AnalyzedFile & Pick<IndexedFile, 'vectors'>;

function versions(embedding?: PassageEncoder['descriptor'], icuVersion = process.versions['icu']) {
  return { policyVersion, chunkerVersion: embedding ? 4 : 3, embedding, lexicalVersion: 2, icuVersion, graphVersion: 4,
    typescriptVersion, csharpVersion, dotnetVersion,
    parserVersions: { markdown: embedding ? 5 : 4, typescript: 5, tsx: 5, javascript: 1, csharp: 6, python: 2, go: 2, rust: 2, java: 2 } };
}

export function compatible(manifest: InformationManifestDto | ReturnType<typeof checkStructuralHead>,
  embedding: PassageEncoder['descriptor'], mode: 'reuse' | 'rebuild' = 'reuse') {
  const { counts: _counts, shards: _shards, profile: _profile, ...previous } = manifest.indexMetadata;
  const expected = versions(manifest.schemaVersion === 3 ? embedding : undefined, mode === 'rebuild' ? previous.icuVersion : undefined);
  if (mode === 'rebuild' && previous.policyVersion === 3) expected.policyVersion = 3;
  return canonicalJson(previous) === canonicalJson(expected);
}

const compilers = { typescript: resolveTypescript, csharp: resolveCsharp };
type Jobs = Record<keyof typeof compilers, { units: ApprovedUnit[]; needed: boolean }> & {
  incompleteCsharp: Set<string>; callingCsharp: Set<string>;
};

// A graph rebuild can require parsing an unchanged file. Its file-local batch is independent of links.
function sameBatch(previous: IndexedFile | undefined, { file, records }: Pick<AnalyzedFile, 'file' | 'records'>) {
  return previous?.file.blob === file.blob && previous.file.size === file.size &&
    previous.records.length === records.length && records.every((record, i) => record.id === previous.records[i]!.id);
}

async function extract(input: BuildInput, file: SourceFile, signal: AbortSignal, jobs: Jobs,
  previous: IndexedFile | undefined, index: number) {
  const text = await readEligible(input.reader, input.pin, file, signal);
  if (!text?.trim()) return null;
  const markdown = /\.md$/iu.test(file.path);
  const doc = markdown ? extractDocument(file, text, input.encoder.budget) : await extractDeclarations(file, text);
  if (doc.parseFailed) return 'malformed';
  const compiler = compilerFor(file.path);
  if (compiler) {
    jobs[compiler].needed ||= !!doc.calls;
    if (compiler === 'csharp' && doc.calls) jobs.callingCsharp.add(posix.dirname(file.path));
    jobs[compiler].units.push({ path: file.path, text, targets: doc.records.map(({ id, start, end }) => ({ id, start, end })) });
  } else if (!doc.records.length && (markdown || !doc.links.length)) return null;
  const unchanged = sameBatch(previous, doc);
  if (!unchanged && doc.records.length) input.progress?.('embedding', index, input.inventory.files.length);
  const vectors = unchanged ? previous!.vectors : await encodeFile(doc, input.encoder, signal);
  const entry: EnrichedFile = { file, records: doc.records, links: referenceKeys(doc, input.inventory.allowed), vectors };
  return { entry, calls: compiler ? doc.calls ?? 0 : 0 };
}

// Keep import-only files when they lead to approved records, never because of a denied path.
function scoped(entries: EnrichedFile[], recordBytes: number) {
  const sources = new Map<string, string[]>();
  const targets = new Set<string>();
  for (const { file, links, records, bindings } of entries) {
    const id = sha256Hex(file.path);
    if (records.length || bindings) targets.add(id);
    else for (const pathId of new Set(links.map(link => link.pathId))) {
      if (!sources.has(pathId)) sources.set(pathId, []);
      sources.get(pathId)!.push(id);
    }
  }
  for (const target of targets) for (const id of sources.get(target) ?? []) targets.add(id);
  let size = recordBytes;
  const approved: EnrichedFile[] = [];
  for (const entry of entries) {
    const { file, links, bindings } = entry;
    if (!targets.has(sha256Hex(file.path))) continue;
    const retained = links.filter(link => targets.has(link.pathId));
    size += Buffer.byteLength(canonicalJson(retained));
    if (bindings) size += Buffer.byteLength(canonicalJson(bindings));
    checkIndexBytes(size);
    approved.push({ ...entry, links: retained });
  }
  return approved;
}

function pack(input: BuildInput, approved: EnrichedFile[], malformed: number, unchanged: boolean): BuildResult {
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
  const indexMetadata = { ...versions(input.encoder.descriptor), profile: profileFor(files),
    counts: countsFor(files, skipped, graph.coverage, malformed), shards };
  const previous = input.prior?.manifest;
  const digest = selectionDigest(input.inventory.groups);
  const noOp = unchanged && previous?.selectionDigest === digest && canonicalJson(indexMetadata) === canonicalJson(previous.indexMetadata);
  const manifest = noOp ? previous : parseInformationManifest({
    schemaVersion: 3, repositoryId: input.pin.repositoryId, selectionDigest: digest,
    source: { ref: input.pin.ref, commit: input.pin.commit },
    lastIndexedAt: input.now().toISOString(), lastIndexedBy: { name: input.author }, indexMetadata,
  });
  tree.set('manifest.json', canonicalJson(manifest));
  validateSnapshot(tree);
  return { kind: noOp ? 'unchanged' : 'prepared', tree, manifest };
}

// Reconstruct omissions from the pinned listing, never a persisted list of rejected paths.
async function previousInputs({ pin, reader, inventory }: BuildInput, prior: ReturnType<typeof validateSnapshot>,
  signal: AbortSignal) {
  const { source, indexMetadata: { counts } } = prior.manifest;
  const published = prior.files.map(entry => entry.file);
  if (!counts.skipped) return { files: published, incompleteCsharp: new Set<string>() };
  if (source.commit === pin.commit) {
    if (counts.skipped !== inventory.skipped + inventory.files.length - published.length) return null;
    return inventory;
  }
  try {
    const historical = await collectInventory(reader, { ...pin, ...source }, signal);
    const approved = new Set(inventory.groups);
    return selectInventory(historical, historical.groups.filter(group => approved.has(groupId(group))).map(group => group.position));
  } catch (error) {
    signal.throwIfAborted();
    // A rewritten history can make the old revision unreachable. Rebuild only from the reviewed tip.
    if (error instanceof Error && ['SOURCE_CHANGED', 'LOCAL_GIT_UNAVAILABLE'].includes(error.message)) return null;
    throw error;
  }
}

function changedCompilers(previous: Pick<BuildInput['inventory'], 'files' | 'incompleteCsharp'>,
  inventory: BuildInput['inventory'], current: Map<string, string>) {
  const rebind = new Set<keyof typeof compilers>();
  for (const file of previous.files) {
    const compiler = compilerFor(file.path);
    if (!compiler) continue;
    const dir = posix.dirname(file.path);
    if (current.get(file.path) !== file.blob || (compiler === 'csharp' &&
      previous.incompleteCsharp.has(dir) !== inventory.incompleteCsharp.has(dir))) rebind.add(compiler);
  }
  return rebind;
}

function compatiblePrior({ prior, pin, inventory, encoder }: BuildInput) {
  return prior && prior.manifest.repositoryId === pin.repositoryId && prior.manifest.source.ref === pin.ref &&
    compatible(prior.manifest, encoder.descriptor) && prior.manifest.selectionDigest === selectionDigest(inventory.groups) ? prior : null;
}

async function reusable(input: BuildInput, signal: AbortSignal) {
  const { inventory } = input;
  const prior = compatiblePrior(input);
  const old = new Map<string, IndexedFile>();
  const omitted = new Set<string>();
  const published = new Map(prior?.files.map(entry => [entry.file.path, entry]));
  const clean = { old, published, omitted, rebind: new Set<keyof typeof compilers>(), malformed: 0 };
  if (!prior || input.rebuildStructure) return clean;
  // With no possible additions or compiler inputs the old shards suffice, even without source history.
  if (inventory.files.every(file => published.has(file.path) && !compilerFor(file.path))) {
    return { ...clean, old: published };
  }
  const previous = await previousInputs(input, prior, signal);
  if (!previous) return clean;
  const paths = new Map(previous.files.map(file => [file.path, file.blob]));
  if (prior.files.some(({ file }) => paths.get(file.path) !== file.blob)) return clean;
  const current = new Map(inventory.files.map(file => [file.path, file.blob]));
  // A former omission can become a target, or supply an intermediate export, even with no prior shard.
  if (inventory.files.some(file => !paths.has(file.path)) ||
    previous.files.some(file => !published.has(file.path) && current.get(file.path) !== file.blob)) return clean;
  const rebind = changedCompilers(previous, inventory, current);
  for (const [path, entry] of published) {
    const compiler = compilerFor(path);
    if (!compiler || !rebind.has(compiler)) old.set(path, entry);
  }
  for (const file of previous.files) if (!published.has(file.path)) omitted.add(file.path);
  return { old, published, omitted, rebind, malformed: prior.manifest.indexMetadata.counts.coverage.malformed };
}

function skipOmission(path: string, plan: Awaited<ReturnType<typeof reusable>>) {
  if (!plan.omitted.has(path)) return false;
  // Re-screen unpublished units only for a compiler rebuilding its complete program.
  const compiler = compilerFor(path);
  return !compiler || !plan.rebind.has(compiler);
}

function reuse({ file, records, vectors, links, bindings }: IndexedFile, selected: Set<string>) {
  return { entry: { file, records, vectors, links: links.filter(link => selected.has(link.pathId)), ...(bindings && { bindings }) },
    calls: bindings?.length ?? 0 };
}

async function bind(entries: AnalyzedFile[], jobs: Jobs, signal: AbortSignal) {
  if (!jobs.typescript.needed && !jobs.csharp.needed) return;
  const bySource = new Map(entries.map(entry => [sha256Hex(entry.file.path), entry]));
  let total = entries.reduce((sum, entry) => sum + entry.links.length + (entry.bindings?.length ?? 0), 0);
  for (const language of ['typescript', 'csharp'] as const) {
    if (!jobs[language].needed) continue;
    let { units } = jobs[language];
    // A rejected file might supply an overload or a global alias. Retain call sites but no targets.
    if (language === 'csharp') {
      units = units.filter(unit => jobs.callingCsharp.has(posix.dirname(unit.path)));
      for (const unit of units) if (jobs.incompleteCsharp.has(posix.dirname(unit.path))) unit.targets = [];
    }
    for (const { source, ...binding } of await compilers[language](units, signal)) {
      const entry = bySource.get(source);
      if (!entry) throw new Error('Invalid binding source');
      const bindings = entry.bindings ??= [];
      bound('References', 'items', ++total, 262_144);
      bound('References', 'items', entry.links.length + bindings.length + 1, 4096);
      bindings.push(binding);
    }
  }
}

export async function buildSnapshot(input: BuildInput, signal: AbortSignal): Promise<BuildResult> {
  const { reader, pin, prior, progress, inventory } = input;
  progress?.('reading', 0, 0);
  signal.throwIfAborted();
  const reusePlan = await reusable(input, signal);
  const { old, omitted } = reusePlan;
  const selectedPathIds = new Set(old.size ? inventory.files.map(file => sha256Hex(file.path)) : []);
  const pending = inventory.files.filter(file => !skipOmission(file.path, reusePlan) && old.get(file.path)?.file.blob !== file.blob);
  if (pending.length) await reader.preload?.(pending, signal);
  const entries: EnrichedFile[] = [];
  const jobs: Jobs = { typescript: { units: [], needed: false }, csharp: { units: [], needed: false },
    incompleteCsharp: new Set(inventory.incompleteCsharp), callingCsharp: new Set() };
  let malformed = reusePlan.malformed;
  let recordBytes = 0;
  let references = 0;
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
    if (skipOmission(file.path, reusePlan)) continue;
    const result = existing?.file.blob === file.blob
      ? reuse(existing, selectedPathIds) : await extract(input, file, signal, jobs, reusePlan.published.get(file.path), index);
    if (!result || result === 'malformed') {
      if (file.path.endsWith('.cs')) jobs.incompleteCsharp.add(posix.dirname(file.path));
      // The prior aggregate already includes every unchanged malformed omission.
      if (result && !omitted.has(file.path)) malformed++;
      continue;
    }
    // Bound pending links now, but charge publication bytes only after pruning skipped destinations.
    const { entry } = result;
    references += entry.links.length + result.calls;
    bound('References', 'items', entry.links.length + result.calls, 4096);
    bound('References', 'items', references, 262_144);
    if (entry.records.length) {
      recordBytes += Buffer.byteLength(canonicalJson(entry.records)) + Buffer.byteLength(canonicalJson(entry.vectors));
      checkIndexBytes(recordBytes);
    }
    entries.push(entry);
  }
  await bind(entries, jobs, signal);
  signal.throwIfAborted();
  const unchanged = prior?.manifest.repositoryId === pin.repositoryId && prior.manifest.source.ref === pin.ref &&
    prior.manifest.source.commit === pin.commit;
  return pack(input, scoped(entries, recordBytes), malformed, unchanged);
}
