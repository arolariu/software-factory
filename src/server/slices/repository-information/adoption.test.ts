import { expect, it, vi } from 'vitest';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { rebuildImported } from './adoption.js';
import { syntheticEncoder } from './encoder.test-helper.js';
import { collectInventory, selectInventory } from './inventory.js';
import { buildSnapshot, validateSnapshot } from './snapshot.js';
import type { SourceReader } from './types.js';

const pin = { repositoryId: '42', ref: 'refs/heads/trunk', commit: 'a'.repeat(40) };
const current = { ...pin, commit: 'b'.repeat(40) };
const signal = new AbortController().signal;
const home = { path: 'docs/home.md', blob: 'c'.repeat(40), size: 4 };
const blank = { path: 'docs/extra.md', blob: 'd'.repeat(40), size: 1 };
const input = { pin, author: 'Fixture', prior: null, encoder: syntheticEncoder(), now: () => new Date(0) };

it('refuses adoption as incompatible when a local vector differs by one float32 step', async () => {
  const reader: SourceReader = { pin: async () => pin, list: async () => [home], read: async () => Buffer.from('Home') };
  const inventory = selectInventory(await collectInventory(reader, pin, signal), [0]);
  const { tree } = await buildSnapshot({ ...input, reader, inventory }, signal);
  const encoder = syntheticEncoder();
  encoder.encode = async (texts, signal) => {
    const vectors = await input.encoder.encode(texts, signal);
    const vector = vectors[0]!;
    vector[vector.indexOf(1)] = 1 - 2 ** -24;
    return vectors;
  };
  await expect(rebuildImported(validateSnapshot(tree), { ...input, reader, inventory, encoder }, signal, () => {}))
    .rejects.toThrow('INCOMPATIBLE');
});

it('recomputes the screened section digest from source, not a self-consistent shard supplied for adoption', async () => {
  const reader: SourceReader = { pin: async () => pin, list: async () => [home], read: async () => Buffer.from('Home') };
  const inventory = selectInventory(await collectInventory(reader, pin, signal), [0]);
  const { tree, manifest } = await buildSnapshot({ ...input, reader, inventory }, signal);
  const { files: [file] } = validateSnapshot(tree);
  const text = canonicalJson({ ...file, records: [{ ...file!.records[0], digest: sha256Hex('Other') }] });
  const shard = manifest.indexMetadata.shards[0]!;
  shard.bytes = Buffer.byteLength(text);
  shard.digest = sha256Hex(text);
  const changed = new Map(tree).set(shard.path, text).set('manifest.json', canonicalJson(manifest));
  await expect(rebuildImported(validateSnapshot(changed), { ...input, reader, inventory }, signal, () => {}))
    .rejects.toThrow('FOREIGN_BRANCH');
});

it.each(['removed', 'ignored', 'changed', 'renamed'] as const)(
  'refuses a reviewed group with a historical member now %s before preloading ordinary blobs', async change => {
    const rules = { path: '.gitignore', blob: 'e'.repeat(40), size: blank.path.length };
    const reviewed = {
      removed: [home], ignored: [home, blank, rules],
      changed: [home, { ...blank, blob: 'f'.repeat(40) }], renamed: [home, { ...blank, path: 'docs/moved.md' }],
    };
    const reader: SourceReader = {
      pin: async () => current,
      list: async source => source.commit === pin.commit ? [home, blank] : reviewed[change],
      read: async (_, file) => Buffer.from(file.path === rules.path ? blank.path : file.path === home.path ? 'Home' : ' '),
    };
    const original = selectInventory(await collectInventory(reader, pin, signal), [0]);
    const snapshot = await buildSnapshot({ ...input, reader, inventory: original }, signal);
    const inventory = selectInventory(await collectInventory(reader, current, signal), [0]);
    const read = vi.spyOn(reader, 'read');
    reader.preload = vi.fn();
    await expect(rebuildImported(validateSnapshot(snapshot.tree), { ...input, pin: current, reader, inventory }, signal, () => {}))
      .rejects.toThrow('FOREIGN_BRANCH');
    expect(reader.preload).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

it('uses exact group identity rather than the current page position at a historical revision', async () => {
  const reader: SourceReader = {
    pin: async () => current,
    list: async source => source.commit === pin.commit ? [home] : [{ ...blank, path: 'a/new.md' }, home],
    read: async () => Buffer.from('Home'),
  };
  const original = selectInventory(await collectInventory(reader, pin, signal), [0]);
  const snapshot = await buildSnapshot({ ...input, reader, inventory: original }, signal);
  const inventory = selectInventory(await collectInventory(reader, current, signal), [1]);
  const read = vi.spyOn(reader, 'read');
  await rebuildImported(validateSnapshot(snapshot.tree), { ...input, pin: current, reader, inventory }, signal, () => {});
  expect(read).toHaveBeenCalledExactlyOnceWith(pin, home, signal);
});
