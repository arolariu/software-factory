import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { connectedFixture } from './fixtures.test-helper.js';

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
