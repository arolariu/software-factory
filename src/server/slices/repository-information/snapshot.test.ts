import { expect, it } from 'vitest';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { evidenceId } from './lexical.js';
import { resolveGraph } from './graph.js';
import { profileFor } from './profile.js';
import { inspectTree } from './adoption.js';
import { languagePacks, packIdentities } from './catalog.js';
import { fixtureStore } from './syntax.test-helper.js';
import { buildSnapshot as build, validateSnapshot } from './snapshot.js';
import { collectInventory, groupId, selectionDigest, selectInventory } from './inventory.js';
import type { SourceReader } from './types.js';

const signal = new AbortController().signal;
const pin = { repositoryId: '42', ref: 'refs/heads/main', commit: 'b'.repeat(40) };
const texts = new Map([['README.md', '# Home\n[Guide](docs/a.md)'], ['docs/a.md', '# Guide\nUnique paragraph']]);
const reader: SourceReader = {
  pin: async () => pin,
  list: async () => [...texts].map(([path, text]) => ({ path, blob: sha256Hex(text).slice(0, 40), size: Buffer.byteLength(text) })),
  read: async (_, file) => Buffer.from(texts.get(file.path)!),
};

const input = { reader, pin, author: 'Fixture', prior: null, now: () => new Date(0) };

async function buildSnapshot(options: Omit<Parameters<typeof build>[0], 'inventory'>, signal: AbortSignal) {
  const inventory = await collectInventory(options.reader, options.pin, signal);
  return build({ ...options, packs: await fixtureStore(), inventory: selectInventory(inventory, inventory.groups.map(g => g.position)) }, signal);
}

it('reads only an edited document beside persistent omissions but revisits new targets', async () => {
  const before = new Map([
    ['home.md', '# Home\n[Guide](empty.md)'], ['notes.md', '# First'], ['empty.md', ' '],
    ['bad.py', 'def ('], ['other.ts', '\0'], ['.gitignore', '*.ignored.cs'], ['omit.ignored.cs', ''],
    ['sample.ts', 'function run() {} run();'], ['View.cs', 'class View { void Run() { Run(); } }'],
    ['unused.ts', 'export {};'],
  ]);
  const after = new Map(before).set('notes.md', '# Second');
  const reads: string[] = [];
  const content = (commit: string) => commit === pin.commit ? before : after;
  const source: SourceReader = {
    ...reader, list: async ({ commit }) => [...content(commit)].map(([path, text]) =>
      ({ path, blob: sha256Hex(text).slice(0, 40), size: text.length })),
    read: async ({ commit }, file) => {
      if (!file.path.endsWith('.gitignore')) reads.push(file.path);
      return Buffer.from(content(commit).get(file.path)!);
    },
  };
  const options = { ...input, reader: source };
  const prior = validateSnapshot((await buildSnapshot(options, signal)).tree);
  expect(prior.manifest.indexMetadata.counts.coverage.malformed).toBe(1);
  expect(prior.files.find(f => f.file.path === 'View.cs')).not.toHaveProperty('bindings');
  reads.length = 0;
  expect((await buildSnapshot({ ...options, prior }, signal)).kind).toBe('unchanged');
  expect(reads).toEqual([]);
  const moved = { ...options, pin: { ...pin, commit: 'd'.repeat(40) } };
  const edit = await buildSnapshot({ ...moved, prior }, signal);
  expect(reads).toEqual(['notes.md']);
  expect(edit.tree).toEqual((await buildSnapshot(moved, signal)).tree);
  after.delete('omit.ignored.cs');
  after.set('other.ignored.txt', '');
  const complete = { ...options, pin: { ...pin, commit: 'e'.repeat(40) } };
  const rebound = await buildSnapshot({ ...complete, prior }, signal);
  expect(rebound.tree).toEqual((await buildSnapshot(complete, signal)).tree);
  expect(rebound.manifest.indexMetadata.counts.coverage.resolved).toBe(0);
  after.set('empty.md', '# Now visible');
  const visible = { ...options, pin: { ...pin, commit: 'f'.repeat(40) } };
  const changed = await buildSnapshot({ ...visible, prior }, signal);
  expect(changed.tree).toEqual((await buildSnapshot(visible, signal)).tree);
  expect(changed.manifest.indexMetadata.counts.coverage.resolved).toBe(1);
  expect([...changed.tree.values()].join('')).not.toMatch(/bad\.py|other\.ts|ignored\.cs|unused\.ts/u);
});

it.each(['empty', 'mixed'])('reads only the edited declaration file beside %s omissions', async scenario => {
  const before = new Map([['app.ts', 'function run() {} run();']]);
  if (scenario === 'mixed') {
    before.set('bad.py', 'def (');
    before.set('broken.ts', 'function (');
    before.set('binary.ts', '\0');
    before.set('unused.ts', 'export {};');
    before.set('other.cs', ' ');
  }
  if (scenario === 'empty') for (let i = 0; i < 4999; i++) before.set(`${i}.md`, '');
  const after = new Map(before).set('app.ts', 'function start() {} start();');
  const content = (commit: string) => commit === pin.commit ? before : after;
  const reads: string[] = [];
  const preloaded: string[] = [];
  const source: SourceReader = {
    ...reader, list: async ({ commit }) => [...content(commit)].map(([path, text]) =>
      ({ path, blob: sha256Hex(text).slice(0, 40), size: text.length })),
    preload: async files => { preloaded.push(...files.map(file => file.path)); },
    read: async ({ commit }, file) => {
      reads.push(file.path);
      return Buffer.from(content(commit).get(file.path)!);
    },
  };
  const options = { ...input, reader: source };
  const prior = validateSnapshot((await buildSnapshot(options, signal)).tree);
  reads.length = preloaded.length = 0;
  const moved = { ...options, pin: { ...pin, commit: 'd'.repeat(40) } };
  const edit = await buildSnapshot({ ...moved, prior }, signal);
  const expected = ['app.ts'];
  expect(reads).toHaveLength(expected.length);
  expect(reads).toEqual(expected);
  expect(preloaded).toEqual(expected);
  expect(edit.manifest.indexMetadata.counts.coverage.malformed).toBe(scenario === 'empty' ? 0 : 2);
  expect([...edit.tree.values()].join('')).not.toMatch(/bad\.py|broken\.ts|binary\.ts|unused\.ts|other\.cs/u);
  expect(edit.tree).toEqual((await buildSnapshot(moved, signal)).tree);
});

it('rebuilds if previous omissions cannot be listed after a history rewrite, not on denial', async () => {
  const filtered: SourceReader = { ...reader, list: async (...args) =>
    [...await reader.list(...args), { path: 'empty.md', size: 0, blob: pin.commit }],
  read: async (source, file, abort) => file.size ? reader.read(source, file, abort) : Buffer.alloc(0) };
  const prior = validateSnapshot((await buildSnapshot({ ...input, reader: filtered }, signal)).tree);
  let reason = 'SOURCE_CHANGED';
  const moved = { ...input, pin: { ...pin, commit: 'f'.repeat(40) }, reader: { ...filtered,
    list: async (source: typeof pin, abort: AbortSignal) => {
      if (source.commit === pin.commit) throw new Error(reason);
      return filtered.list(source, abort);
    },
  } };
  expect((await buildSnapshot({ ...moved, prior }, signal)).tree).toEqual((await buildSnapshot(moved, signal)).tree);
  reason = 'ACCESS_DENIED';
  await expect(buildSnapshot({ ...moved, prior }, signal)).rejects.toThrow('ACCESS_DENIED');
});

it('drops the old target after rename', async () => {
  const map = new Map([['root.md', '[Guide](old.js)'], ['old.js', 'export class ReadData {}'],
    ['api.ts', 'import "./old.js"; export function fetchData() {}'], ['bad.py', 'def ('], ['dup/other.js', 'export class ReadData {}']]);
  const fixture = { ...reader, list: async () => [...map].map(([path, text]) =>
    ({ path, size: Buffer.byteLength(text), blob: sha256Hex(text).slice(0, 40) })),
  read: async (_: unknown, file: { path: string }) => Buffer.from(map.get(file.path)!) };
  const options = { ...input, reader: fixture };
  const prior = validateSnapshot((await buildSnapshot(options, signal)).tree);
  expect(prior.graph.coverage).toMatchObject({ resolved: 2, missing: 0, ambiguous: 0 });
  expect(prior.manifest.indexMetadata.counts.coverage.malformed).toBe(1);
  expect(prior.manifest.indexMetadata.profile).toMatchObject({ formats: { javascript: 2, typescript: 1, markdown: 1 },
    identifiers: { camel: 1, pascal: 2 } });
  map.set('new.js', map.get('old.js')!);
  map.delete('old.js');
  const moved = { ...options, pin: { ...pin, commit: 'f'.repeat(40) } };
  const incremental = validateSnapshot((await buildSnapshot({ ...moved, prior }, signal)).tree);
  const fresh = validateSnapshot((await buildSnapshot(moved, signal)).tree);
  expect(incremental.graph).toEqual(fresh.graph);
  expect(incremental.files).toEqual(fresh.files);
  expect(incremental.manifest.indexMetadata).toEqual(fresh.manifest.indexMetadata);
  expect(incremental.graph.coverage.resolved).toBe(0);
  expect(JSON.stringify(incremental)).not.toContain(sha256Hex('old.js'));
});

it('removes ignored intermediaries, destination terms and their profile contributions during reuse', async () => {
  const map = new Map([['a.js', 'import "./秘密.js"; export class A {}'], ['秘密.js', 'import "./z.js"; export class 漢字 {}'],
    ['z.js', 'export class Z {}'], ['README.md', '[A](秘密.js)']]);
  const options = { ...input, reader: { ...reader, list: async () => [...map].map(([path, text]) =>
    ({ path, size: Buffer.byteLength(text), blob: sha256Hex(text).slice(0, 40) })),
  read: async (_: unknown, file: { path: string }) => Buffer.from(map.get(file.path)!) } };
  const prior = validateSnapshot((await buildSnapshot(options, signal)).tree);
  expect(prior.manifest.indexMetadata.profile.scripts.han).toBeGreaterThan(0);
  map.set('.gitignore', '秘密.js');
  const copy = validateSnapshot((await buildSnapshot({ ...options, prior }, signal)).tree);
  expect(copy.manifest.indexMetadata.profile.scripts.han).toBe(0);
  expect(copy.files.flatMap(f => f.links)).toEqual([]);
  expect(JSON.stringify(copy)).not.toMatch(new RegExp(`秘密|漢字|${sha256Hex('秘密.js')}`));
});

it('publishes structural evidence offline without vectors', async () => {
  const first = await buildSnapshot(input, signal);
  const { manifest, files } = validateSnapshot(first.tree);
  const file = files[0]!;
  expect(manifest.schemaVersion).toBe(4);
  expect(manifest.indexMetadata.packs).toEqual([{ id: 'markdown', version: 4, adapter: 'markdown' }]);
  expect(file).not.toHaveProperty('vectors');
  expect(manifest.indexMetadata).not.toHaveProperty('embedding');
  expect(manifest.indexMetadata.counts).toEqual({ files: 2, sections: 2, symbols: 0, references: 1, skipped: 0,
    coverage: { resolved: 1, missing: 0, ambiguous: 0, unsupported: 0, malformed: 0 } });
  const rebuilt = await buildSnapshot(input, signal);
  expect(rebuilt.tree).toEqual(first.tree);
});

it('accepts a 256-character identifier posting only in its exact signature spelling', async () => {
  const name = '𐐀'.repeat(256);
  const text = `function ${name}() {}`;
  const source = { ...reader, list: async () => [{ path: 'a.ts', size: Buffer.byteLength(text), blob: pin.commit }],
    read: async () => Buffer.from(text) };
  const { manifest, tree } = await buildSnapshot({ ...input, reader: source }, signal);
  const { files } = validateSnapshot(tree);
  const record = files[0]!.records[0]!;
  expect(record.terms).toContain(name);
  record.terms[record.terms.indexOf(name)] = name.toLowerCase();
  const body = canonicalJson(files[0]);
  const shard = manifest.indexMetadata.shards[0]!;
  shard.digest = sha256Hex(body);
  shard.bytes = Buffer.byteLength(body);
  manifest.indexMetadata.profile = profileFor(files, languagePacks.filter(pack => pack.id === 'typescript'));
  const altered = new Map(tree).set(shard.path, body).set('manifest.json', canonicalJson(manifest));
  expect(() => validateSnapshot(altered)).toThrow('Invalid evidence span');
});

it('requires a fresh build for the previous case-insensitive ignore policy', async () => {
  const { manifest, tree } = await buildSnapshot(input, signal);
  manifest.indexMetadata.policyVersion = 3;
  const previous = new Map(tree).set('manifest.json', canonicalJson(manifest));
  expect(() => inspectTree(previous, pin, input.author, false)).toThrow('INCOMPATIBLE');
  expect(inspectTree(previous, pin, input.author, true).prior).toBeNull();
  expect((await buildSnapshot({ ...input, prior: validateSnapshot(previous) }, signal)).kind).toBe('prepared');
});

it('never reuses or adopts an index built against different ICU data', async () => {
  const { manifest, tree } = await buildSnapshot(input, signal);
  manifest.indexMetadata.icuVersion = '1.0';
  const foreign = new Map(tree).set('manifest.json', canonicalJson(manifest));
  expect(() => inspectTree(foreign, pin, input.author, false)).toThrow('INCOMPATIBLE');
  expect(inspectTree(foreign, pin, input.author, true).prior).toBeNull();
  const rebuilt = await buildSnapshot({ ...input, prior: validateSnapshot(foreign) }, signal);
  expect(rebuilt.kind).toBe('prepared');
  expect(rebuilt.manifest.indexMetadata.icuVersion).toBe(process.versions['icu']);
});

it('accepts only contiguous continuations and matching anchors for long sections', async () => {
  const text = '# Title\n' + 'a'.repeat(4100);
  const source = { ...reader, list: async () => [{ path: 'a.md', size: text.length, blob: pin.commit }],
    read: async () => Buffer.from(text) };
  const { manifest, tree } = await buildSnapshot({ ...input, reader: source }, signal);
  const shard = manifest.indexMetadata.shards[0]!;
  const file = validateSnapshot(tree).files[0]!;
  const second = file.records[1]!;
  for (const patch of [{ anchorId: '1'.repeat(64) }, { title: 'Unexpected' },
    { start: second.start + 1, id: evidenceId(second.sourceId, pin.commit, second.start + 1, second.end) }]) {
    const body = canonicalJson({ ...file, records: [file.records[0], { ...second, ...patch }] });
    shard.bytes = Buffer.byteLength(body);
    shard.digest = sha256Hex(body);
    const invalid = new Map(tree).set(shard.path, body).set('manifest.json', canonicalJson(manifest));
    expect(() => validateSnapshot(invalid)).toThrow();
  }
});

it('commits to sorted group digests even when every file is skipped at the same revision', async () => {
  const blank = { ...reader, list: async () => ['notes/one.md', 'z/two.md'].map(path => ({ path, blob: pin.commit, size: 1 })),
    read: async () => Buffer.from(' ') };
  const inventory = await collectInventory(blank, pin, signal);
  const full = await build({ ...input, reader: blank, inventory: selectInventory(inventory, [0, 1]) }, signal);
  const narrow = await build({ ...input, reader: blank, prior: validateSnapshot(full.tree),
    inventory: selectInventory(inventory, [0]) }, signal);
  expect(narrow.manifest.indexMetadata).toEqual(full.manifest.indexMetadata);
  expect(narrow.kind).toBe('prepared');
  // The digest of ["z","markdown"] sorts before the digest of ["notes","markdown"].
  expect(full.manifest.selectionDigest).toBe('81866a22ae36c3944d9777de2a1e7e81ad843d67a49743f97e11b42e662c68cc');
  expect(narrow.manifest.selectionDigest).toBe('32b071dc6f84bd48b648a25adf746b2853d89c5d19cd98ac15a647ed46521350');
  expect(full.tree.get('manifest.json')).not.toContain('notes');
});

it('reports the per-file record limit without identifying the source', async () => {
  const text = '# Item\n'.repeat(4097);
  const many = { ...reader, list: async () => [{ path: 'docs/example.md', blob: pin.commit, size: text.length }],
    read: async () => Buffer.from(text) };
  await expect(buildSnapshot({ ...input, reader: many }, signal)).rejects.toMatchObject({
    message: 'LIMIT_EXCEEDED', limit: { resource: 'Section records', unit: 'items', actual: 4097, maximum: 4096 },
  });
});

it('reports excessive structural links before graph expansion', async () => {
  const text = '[x](#a) '.repeat(4097);
  const many = { ...reader, list: async () => [{ path: 'a.md', blob: pin.commit, size: text.length }],
    read: async () => Buffer.from(text) };
  await expect(buildSnapshot({ ...input, reader: many }, signal)).rejects.toMatchObject({
    limit: { resource: 'References', unit: 'items', actual: 4097, maximum: 4096 },
  });
});

it('bounds selected references during extraction, counting only current targets on reuse', async () => {
  const paths = Array.from({ length: 64 }, (_, i) => `${i}.js`);
  const contents = new Map(paths.map(path => [path, 'export class A {}']));
  const link = 'import "./z.js";\n';
  contents.set('removed.js', 'export class Removed {}');
  contents.set('x.js', `import "./removed.js";\n${link}`);
  contents.set('z.js', 'export class Z {}');
  const source: SourceReader = {
    ...reader, list: async () => [...contents].map(([path, text]) =>
      ({ path, blob: sha256Hex(text).slice(0, 40), size: Buffer.byteLength(text) })),
    read: async (_, file) => Buffer.from(contents.get(file.path)!),
  };
  const prior = validateSnapshot((await buildSnapshot({ ...input, reader: source }, signal)).tree);
  contents.delete('removed.js');
  for (const path of paths) contents.set(path, link.repeat(4096));
  // The one remaining import in x.js must stop extraction before z.js hits its own per-file limit.
  contents.set('z.js', link.repeat(4097));
  const next = { ...input, reader: source, prior, pin: { ...pin, commit: 'c'.repeat(40) } };
  await expect(buildSnapshot(next, signal)).rejects.toMatchObject({
    message: 'LIMIT_EXCEEDED', limit: { resource: 'References', unit: 'items', actual: 262_145, maximum: 262_144 },
  });
});

it('charges pruned references from skipped and retained sources before incremental graph expansion', async () => {
  const link = 'import "./empty.js";\n';
  const declaration = 'export class Visible {}';
  const before = new Map([['empty.js', ''], ['x.js', declaration]]);
  for (let i = 0; i < 64; i++) before.set(`${i}.js`, link.repeat(4096) + (i % 2 ? declaration : ''));
  const after = new Map(before).set('x.js', link + declaration);
  const content = (commit: string) => commit === pin.commit ? before : after;
  const reads: string[] = [];
  const source: SourceReader = {
    ...reader, list: async ({ commit }) => [...content(commit)].map(([path, text]) =>
      ({ path, blob: sha256Hex(text).slice(0, 40), size: text.length })),
    read: async ({ commit }, file) => {
      reads.push(file.path);
      return Buffer.from(content(commit).get(file.path)!);
    },
  };
  const options = { ...input, reader: source };
  const prior = validateSnapshot((await buildSnapshot(options, signal)).tree);
  expect(prior.manifest.indexMetadata.counts).toMatchObject({ files: 33, references: 0 });
  expect(JSON.stringify(prior)).not.toMatch(new RegExp(`empty\\.js|${sha256Hex('empty.js')}`));
  const moved = { ...options, pin: { ...pin, commit: 'd'.repeat(40) } };
  for (const baseline of [null, prior]) {
    reads.length = 0;
    await expect(buildSnapshot({ ...moved, prior: baseline }, signal).then(r => r.kind)).rejects.toMatchObject({
      message: 'LIMIT_EXCEEDED', limit: { resource: 'References', actual: 262_145, maximum: 262_144 },
    });
    if (baseline) expect(reads).toEqual(['x.js']);
  }
  after.set('1.js', link.repeat(4095) + declaration);
  const balanced = { ...moved, pin: { ...pin, commit: 'e'.repeat(40) } };
  const edit = await buildSnapshot({ ...balanced, prior }, signal);
  expect(edit.tree).toEqual((await buildSnapshot(balanced, signal)).tree);
});

it('restores pruned import chains when their omitted destination becomes indexable', async () => {
  const before = new Map([['entry.js', 'import "./bridge.js"; export class Entry {}'],
    ['bridge.js', 'import "./empty.js";'], ['empty.js', '']]);
  const after = new Map(before).set('empty.js', 'export class Target {}');
  const content = (commit: string) => commit === pin.commit ? before : after;
  const source: SourceReader = {
    ...reader, list: async ({ commit }) => [...content(commit)].map(([path, text]) =>
      ({ path, blob: sha256Hex(text).slice(0, 40), size: text.length })),
    read: async ({ commit }, file) => Buffer.from(content(commit).get(file.path)!),
  };
  const options = { ...input, reader: source };
  const prior = validateSnapshot((await buildSnapshot(options, signal)).tree);
  expect(prior.manifest.indexMetadata.counts).toMatchObject({ files: 1, references: 0 });
  for (const path of ['empty.js', 'bridge.js']) {
    expect(JSON.stringify(prior)).not.toContain(path);
    expect(JSON.stringify(prior)).not.toContain(sha256Hex(path));
  }
  const moved = { ...options, pin: { ...pin, commit: 'd'.repeat(40) } };
  const visible = await buildSnapshot({ ...moved, prior }, signal);
  expect(visible.tree).toEqual((await buildSnapshot(moved, signal)).tree);
  expect(visible.manifest.indexMetadata.counts).toMatchObject({ files: 3, references: 2, coverage: { resolved: 2 } });
});

it.each([
  [100_001, 1, { resource: 'Source entries', unit: 'items', actual: 100_001, maximum: 100_000 }],
  [5001, 1, { resource: 'Source files', unit: 'items', actual: 5001, maximum: 5000 }],
  [129, 524_288, { resource: 'Source files', unit: 'bytes', actual: 67_633_152, maximum: 67_108_864 }],
  [4097, 1, { resource: 'Index shards', unit: 'items', actual: 4097, maximum: 4096 }],
] as const)('reports the applicable limit for %i files of %i bytes', async (length, size, limit) => {
  const list = async () => Array.from({ length }, (_, i) => ({ path: `docs/${i}.md`, blob: pin.commit, size }));
  const many = { ...reader, list, read: async () => Buffer.from('x') };
  await expect(buildSnapshot({ ...input, reader: many }, signal)).rejects.toMatchObject({ message: 'LIMIT_EXCEEDED', limit });
});

async function fullIndex() {
  const { manifest, tree } = await buildSnapshot(input, signal);
  const schema = tree.get('schema.json')!;
  const full = new Map([['schema.json', schema]]);
  const { indexMetadata } = manifest;
  manifest.selectionDigest = selectionDigest([groupId({ directory: 'records', format: 'typescript' })]);
  const count = 1024;
  indexMetadata.counts = { files: 16, symbols: 16 * count, sections: 0, references: 0, skipped: 0,
    coverage: { resolved: 0, missing: 0, ambiguous: 0, unsupported: 0, malformed: 0 } };
  const packs = languagePacks.filter(pack => pack.id === 'typescript');
  indexMetadata.packs = packIdentities(packs);
  const profile = profileFor([], packs);
  profile.formats['typescript'] = 16;
  profile.identifiers.other = profile.passages = 16 * count;
  indexMetadata.profile = profile;
  indexMetadata.shards = Array.from({ length: 16 }, (_, i) => ({
    kind: 'records', path: `records/${String(i).padStart(4, '0')}.json`, digest: '0'.repeat(64), bytes: 4 * 1024 ** 2,
  }));
  // Reserve the metadata in one shard. Its byte count stays seven digits and digests have fixed width.
  indexMetadata.shards[0]!.bytes -= Buffer.byteLength(schema) + Buffer.byteLength(canonicalJson(manifest));
  for (const shard of indexMetadata.shards) {
    const file = { path: `${shard.path}.ts`, blob: pin.commit, size: count };
    const sourceId = sha256Hex(file.path);
    const records = Array.from({ length: count }, (_, start) => ({
      sourceId, id: evidenceId(sourceId, file.blob, start, start + 1), start, end: start + 1, title: 'x', terms: [],
      length: 0, frequencies: [], kind: 'declaration' as const, language: 'typescript' as const,
      declarationKind: 'function_declaration', signature: 'x()',
    }));
    const body = { file, records, links: [], ...resolveGraph([{ file, records, links: [] }]).entries[0]! };
    const room = shard.bytes - Buffer.byteLength(JSON.stringify(body));
    for (const [i, record] of records.entries()) {
      record.signature = `x(${'x'.repeat(Math.floor(room / count) + Number(i < room % count))})`;
    }
    const text = canonicalJson(body);
    shard.digest = sha256Hex(text);
    full.set(shard.path, text);
  }
  return full.set('manifest.json', canonicalJson(manifest));
}

it('accepts exactly 64 MiB but refuses one extra UTF-8 byte on validation and before publication', async () => {
  const tree = await fullIndex();
  const bytes = () => [...tree.values()].reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  const maximum = 64 * 1024 ** 2;
  expect(bytes()).toBe(maximum);
  const prior = validateSnapshot(tree);
  const author = 'Fixturé';
  tree.set('manifest.json', canonicalJson({ ...prior.manifest, lastIndexedBy: { name: author } }));
  const actual = bytes();
  expect(actual).toBe(maximum + 1);
  const limit = { resource: 'Index', unit: 'bytes', actual, maximum };
  expect.soft(() => validateSnapshot(tree)).toThrow(expect.objectContaining({ message: 'LIMIT_EXCEEDED', limit }));
  const unchanged = { ...reader, list: async () => prior.files.map(entry => entry.file) };
  const next = { ...input, prior, author, reader: unchanged, pin: { ...pin, commit: 'c'.repeat(40) } };
  await expect(buildSnapshot(next, signal).then(result => result.kind)).rejects.toMatchObject({ message: 'LIMIT_EXCEEDED', limit });
});

it('charges only scoped links near 64 MiB when a reused import target disappears', async () => {
  // Repeated fallback titles fill nearly 64 MiB after the edit. The old imports would add over 6 MB.
  const directory = `${'가'.repeat(76)}/`.repeat(13);
  const docs = Array.from({ length: 17 }, (_, i) => `${directory}${i}.md`);
  const contents = new Map(docs.map(path => [path, 'before']));
  contents.set('z.js', 'export class Z {}');
  for (let i = 0; i < 11; i++) contents.set(`${i}.js`, 'import "./z.js";\n'.repeat(4096));
  const source: SourceReader = {
    ...reader, list: async () => [...contents].map(([path, text]) =>
      ({ path, blob: sha256Hex(text).slice(0, 40), size: Buffer.byteLength(text) })),
    read: async (_, file) => Buffer.from(contents.get(file.path)!),
  };
  const prior = validateSnapshot((await buildSnapshot({ ...input, reader: source }, signal)).tree);
  contents.delete('z.js');
  for (const path of docs) contents.set(path, '#\nx\n'.repeat(1075));
  const next = { ...input, reader: source, pin: { ...pin, commit: 'c'.repeat(40) } };
  const incremental = (await buildSnapshot({ ...next, prior }, signal)).manifest;
  expect(incremental.indexMetadata.counts).toMatchObject({ files: 17, references: 0 });
  expect(incremental).toEqual((await buildSnapshot(next, signal)).manifest);
});

it('preloads only eligible blobs that still require extraction', async () => {
  const batches: string[][] = [];
  const preloading: SourceReader = {
    ...reader, list: async (...args) => [...await reader.list(...args), { path: 'vendor/x.ts', blob: pin.commit, size: 0 }],
    preload: async files => { batches.push(files.map(f => f.path)); },
  };
  const first = await buildSnapshot({ ...input, reader: preloading }, signal);
  await buildSnapshot({ ...input, reader: preloading, prior: validateSnapshot(first.tree) }, signal);
  expect(batches).toEqual([['README.md', 'docs/a.md']]);
});

it('does not carry an omitted link target through a skipped shard at the same revision', async () => {
  const contents = new Map([['root.md', '# [Guide](elsewhere/(draft)/privatecanary.md)\n[See](elsewhere/(draft)/privatecanary.md) tail'],
    ['elsewhere/(draft)/privatecanary.md', '\0']]);
  const source: SourceReader = {
    ...reader, list: async () => [...contents].map(([path, text]) => ({ path, blob: pin.commit, size: text.length })),
    read: async (_, file) => Buffer.from(contents.get(file.path)!),
  };
  const inventory = await collectInventory(source, pin, signal);
  const full = await build({ ...input, reader: source, inventory: selectInventory(inventory, [0, 1]) }, signal);
  const narrow = await build({ ...input, reader: source, inventory: selectInventory(inventory, [0]),
    prior: validateSnapshot(full.tree) }, signal);
  const { files } = validateSnapshot(narrow.tree);
  expect(files).toMatchObject([{ file: { path: 'root.md' }, links: [], edges: [{ kind: 'contains' }] }]);
  expect(JSON.stringify(files)).not.toContain('privatecanary');
  expect(files[0]!.records[0]!.terms).toContain('tail');
});

it('respects cancellation between listing and preloading', async () => {
  const controller = new AbortController();
  const cancelled: SourceReader = {
    ...reader,
    list: async (...args) => { controller.abort(); return reader.list(...args); },
    preload: async () => { throw new Error('preloaded after cancellation'); },
  };
  await expect(buildSnapshot({ ...input, reader: cancelled }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
});

it('counts long sections once and rejects oversize spans even with a consistent ID and digest', async () => {
  const text = '# Large\n' + 'x'.repeat(4100);
  const long: SourceReader = { ...reader,
    list: async () => [{ path: 'README.md', blob: pin.commit, size: text.length }], read: async () => Buffer.from(text) };
  const { tree, manifest } = await buildSnapshot({ ...input, reader: long }, signal);
  const file = validateSnapshot(tree).files[0]!;
  expect(file.records).toHaveLength(2);
  expect(manifest.indexMetadata.counts.sections).toBe(1);
  const record = file.records[0]!;
  const id = sha256Hex(JSON.stringify([record.sourceId, pin.commit, 0, text.length]));
  const body = canonicalJson({ ...file, records: [{ ...record, end: text.length, id }] });
  const shard = manifest.indexMetadata.shards[0]!;
  shard.digest = sha256Hex(body);
  shard.bytes = Buffer.byteLength(body);
  const copy = new Map(tree).set(shard.path, body).set('manifest.json', canonicalJson(manifest));
  expect(() => validateSnapshot(copy)).toThrow('Invalid evidence span');
});

it('rejects internally inconsistent evidence even when the shard digest is recomputed', async () => {
  const { tree, manifest } = await buildSnapshot(input, signal);
  const { files } = validateSnapshot(tree);
  const file = files[0]!;
  const record = file.records[0]!;
  const shard = manifest.indexMetadata.shards[0]!;
  for (const change of [
    { file: { ...file.file, path: 'vendor/doc.md' } }, { vectors: [] }, { links: [] },
    { records: [{ ...record, id: '0'.repeat(64) }] }, { records: [{ ...record, signature: 'not a section' }] },
    { records: [{ ...record, start: record.end }] }, { records: [{ ...record, end: file.file.size + 1 }] },
    { file: files[1]!.file }, { unexpected: true }, { records: [{ ...record, frequencies: [0] }] },
    { records: [{ ...record, terms: ['invalid prose'] }] }, { records: [{ ...record, length: 0 }] },
    { edges: file.edges.map(edge => ({ ...edge, target: '0'.repeat(64) })) },
    { links: [{ ...file.links[0], start: -1 }] },
  ]) {
    const text = canonicalJson({ ...file, ...change });
    const altered = { ...shard, digest: sha256Hex(text), bytes: Buffer.byteLength(text) };
    const metadata = { ...manifest.indexMetadata, shards: [altered, ...manifest.indexMetadata.shards.slice(1)] };
    const copy = new Map(tree).set(shard.path, text).set('manifest.json', canonicalJson({ ...manifest, indexMetadata: metadata }));
    expect(() => validateSnapshot(copy)).toThrow();
  }
  expect(() => validateSnapshot(new Map())).toThrow();
  expect(() => validateSnapshot(new Map(tree).set('schema.json', '{}'))).toThrow();
  expect(() => validateSnapshot(new Map(tree).set(shard.path, ' '.repeat(shard.bytes)))).toThrow('digest');
});

it('reuses unchanged evidence, drops ignored files, updates references and matches a clean rebuild', async () => {
  const first = await buildSnapshot(input, signal);
  const prior = validateSnapshot(first.tree);
  expect(prior.files.flatMap(f => f.edges).filter(e => e.kind === 'link').map(e => e.state)).toEqual(['resolved']);
  expect([...first.tree.values()].join('')).not.toContain('Unique paragraph');
  const noRead = { ...reader, read: async () => { throw new Error('unexpected read'); } };
  expect((await buildSnapshot({ ...input, reader: noRead, prior }, signal)).kind).toBe('unchanged');
  const moved = { ...input, pin: { ...pin, commit: 'c'.repeat(40) } };
  expect((await buildSnapshot({ ...moved, prior }, signal)).kind).toBe('prepared');
  texts.set('.gitignore', 'docs/a.md');
  texts.set('docs/b.md', '# Replacement');
  const next = await buildSnapshot({ ...moved, prior }, signal);
  const filtered = validateSnapshot(next.tree);
  expect(filtered.files.flatMap(f => f.edges).filter(e => e.kind === 'link')).toEqual([]);
  expect(filtered.files.flatMap(f => f.links)).toEqual([]);
  expect(filtered.manifest.indexMetadata.counts.references).toBe(0);
  expect(next.tree).toEqual((await buildSnapshot(moved, signal)).tree);
  // Keep the old pin immutable when removing its ignore rules at the new tip.
  const history = await reader.list(moved.pin, signal);
  texts.delete('.gitignore');
  const restored = await buildSnapshot({ ...input, prior: filtered, reader: {
    ...reader,
    list: async (source, abort) => source.commit === moved.pin.commit ? history : reader.list(source, abort),
    read: async (source, file, abort) => source.commit === moved.pin.commit && file.path === '.gitignore'
      ? Buffer.from('docs/a.md') : reader.read(source, file, abort),
  } }, signal);
  expect(validateSnapshot(restored.tree).files.flatMap(f => f.edges).filter(e => e.kind === 'link').map(e => e.state))
    .toEqual(['resolved']);
  texts.delete('docs/b.md');
  const rebound = await buildSnapshot({ ...input, prior, pin: { ...pin, repositoryId: '43' } }, signal);
  expect(rebound.kind).toBe('prepared');
  expect(rebound.manifest.repositoryId).toBe('43');
  for (const path of ['records/0000.json', 'extra.js', 'manifest.json']) {
    expect(() => validateSnapshot(new Map(first.tree).set(path, '{}'))).toThrow();
  }
});
