import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { languagePacks } from './catalog.js';
import { syntheticEncoder } from './encoder.test-helper.js';
import { collectInventory, selectInventory } from './inventory.js';
import { buildSnapshot, validateSnapshot } from './snapshot.js';
import { fixtureStore, seedFixture } from './syntax.test-helper.js';
import type { LanguagePack, SourceReader } from './types.js';

const signal = new AbortController().signal;
const pin = { repositoryId: '42', ref: 'refs/heads/main', commit: 'b'.repeat(40) };
const catalog: LanguagePack[] = [
  { ...languagePacks.find(p => p.id === 'typescript')!, id: 'strata', suffixes: ['.s1'] },
  { ...languagePacks.find(p => p.id === 'python')!, id: 'delta', suffixes: ['.s2'] },
];
const files = new Map([
  ['a.s1', 'import "./b.s2"; import "./omit/c.s2"; export function Read(x: number) { hidden(); }'],
  ['b.s2', '# 🚀\r\ndef read_data(x): pass'],
  ['omit/c.s2', 'def forbidden(): pass'], ['secret.s2', 'def not_allowed(): pass'],
]);
const reader: SourceReader = {
  pin: async () => pin,
  list: async () => [...files].map(([path, text]) => ({ path, blob: sha256Hex(text).slice(0, 40), size: Buffer.byteLength(text) })),
  read: async (_, file) => {
    if (!['a.s1', 'b.s2'].includes(file.path)) throw new Error('Denied file read');
    return Buffer.from(files.get(file.path)!);
  },
};

async function input(release = catalog) {
  const list = await collectInventory(reader, pin, signal, release);
  return { pin, reader, inventory: selectInventory(list, list.groups.filter(g => g.directory === '.').map(g => g.position)),
    author: 'Fixture', now: () => new Date(0), prior: null, encoder: syntheticEncoder() };
}

it('composes two new formats through approved inventory, byte spans, profiles and graph without binding calls', async () => {
  const options = { ...await input(), packs: await fixtureStore() };
  const { tree, manifest } = await buildSnapshot(options, signal);
  expect(manifest.indexMetadata.profile.formats).toEqual({ delta: 1, strata: 1 });
  expect(manifest.indexMetadata.packs.map(p => p.id)).toEqual(['delta', 'strata']);
  const prior = validateSnapshot(tree, catalog);
  expect(prior.files.map(f => f.records)).toMatchObject([
    [{ language: 'strata', signature: 'Read(x: number)', start: 55, end: 59 }],
    [{ language: 'delta', signature: 'read_data(x)', start: 12, end: 21 }],
  ]);
  expect(prior.files.map(f => f.edges.map(e => e.kind))).toEqual([['defines', 'import'], ['defines']]);
  expect(prior.files[0]!.edges[1]!.target).toBe(sha256Hex('b.s2'));
  expect([...tree.values()].join('')).not.toMatch(/forbidden|hidden|not_allowed|omit|bindings|compiler/iu);
  expect(() => validateSnapshot(tree)).toThrow();
  expect((await buildSnapshot({ ...options, prior }, signal)).kind).toBe('unchanged');
  for (const patch of [{ id: 'ghost' }, { id: 'strata' }, { rulesDigest: 'c'.repeat(64) },
    { grammarDigest: 'd'.repeat(64) }, { version: 2 }, { abi: 99 }]) {
    const packs = [{ ...manifest.indexMetadata.packs[0], ...patch }, manifest.indexMetadata.packs[1]];
    const patchTree = new Map(tree).set('manifest.json', canonicalJson({
      ...manifest, indexMetadata: { ...manifest.indexMetadata, packs },
    }));
    expect(() => validateSnapshot(patchTree, catalog)).toThrow();
  }
});

it('requires all selected grammar and rule leases before reading code, even after warm reuse', async () => {
  const options = await input();
  const root = await mkdtemp(join(tmpdir(), 'syntax-leases-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const packs = await seedFixture(join(root, 'packs'), catalog, catalog);
  const prior = validateSnapshot((await buildSnapshot({ ...options, packs }, signal)).tree, catalog);
  const read = vi.spyOn(reader, 'read');
  await expect(buildSnapshot(options, signal)).rejects.toThrow('PACK_MISSING');
  const incompatible = await input(catalog.map(pack => ({ ...pack, abi: 17 })));
  await expect(buildSnapshot({ ...incompatible, packs }, signal)).rejects.toThrow('INVALID_PACK');
  await packs.remove(catalog[1]!.files[1]!);
  await expect(buildSnapshot({ ...options, packs, prior }, signal)).rejects.toThrow('PACK_MISSING');
  await packs.remove(catalog[0]!.files[0]!);
  expect(read).not.toHaveBeenCalled();
  read.mockRestore();
});
