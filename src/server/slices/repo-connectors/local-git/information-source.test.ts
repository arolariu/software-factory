import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { connectedFixture } from './fixtures.test-helper.js';

it('preserves binary boundaries and rechecks a preloaded binding on cancellation, directory replacement and disconnect', async () => {
  const { connector, binding, root, owner, connectionId, git } = await connectedFixture();
  const bytes = Buffer.from([0, 10, 255, 13, 10]);
  writeFileSync(join(root, 'binary.ts'), bytes);
  git('add', 'binary.ts');
  git('commit', '-qm', 'binary fixture');
  const source = connector.informationSource(binding);
  const signal = new AbortController().signal;
  const pin = await source.pin(signal);
  const files = await source.list(pin, signal);
  expect(source.preload).toBeTypeOf('function');
  await source.preload(files, signal);
  expect(await source.read(pin, files[1]!, signal)).toEqual(bytes);
  await expect(source.read(pin, files[0]!, AbortSignal.abort())).rejects.toThrow();
  renameSync(root, `${root}-retired`);
  mkdirSync(root);
  await expect(source.read(pin, files[0]!, signal)).rejects.toMatchObject({ code: 'LOCAL_GIT_CHANGED' });
  await expect(source.preload(files, signal)).rejects.toMatchObject({ code: 'LOCAL_GIT_CHANGED' });
  connector.disconnect(connectionId, owner);
  await expect(source.pin(signal)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
});

it('refuses a batch that loses its grant while Git is reading', async () => {
  const { connector, binding, owner, connectionId } = await connectedFixture();
  const source = connector.informationSource(binding);
  const signal = new AbortController().signal;
  const files = await source.list(await source.pin(signal), signal);
  expect(source.preload).toBeTypeOf('function');
  const batch = source.preload(files, signal);
  connector.disconnect(connectionId, owner);
  await expect(batch).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
});

it('indexes only regular committed files and reads the pinned blob, not the working tree', async () => {
  const { connector, binding, root, initial, git } = await connectedFixture();
  const source = connector.informationSource(binding);
  const signal = new AbortController().signal;
  const pin = await source.pin(signal);
  expect(pin.commit).toBe(initial);
  writeFileSync(join(root, 'README.md'), 'uncommitted');
  const files = await source.list(pin, signal);
  expect(files.map(file => file.path)).toEqual(['README.md']);
  expect((await source.read(pin, files[0]!, signal)).toString()).toBe('initial\n');
  git('update-index', '--add', '--cacheinfo', `120000,${files[0]!.blob},link.md`);
  git('update-index', '--add', '--cacheinfo', `160000,${initial},module`);
  git('commit', '-qm', 'special entries');
  expect((await source.list(await source.pin(signal), signal)).map(file => file.path)).toEqual(['README.md']);
});
