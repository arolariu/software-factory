import { expect, it } from 'vitest';
import { connectedFixture } from './fixtures.test-helper.js';

it('refuses to commit a prepared ref after the owner disconnects during preparation', async () => {
  const { connector, binding, initial, owner, connectionId } = await connectedFixture();
  const target = connector.informationPublication(binding);
  const write = target.write(null, initial, new Map([['manifest.json', '{}']]), 'Index repository');
  connector.disconnect(connectionId, owner);
  await expect(write).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(await target.head()).toBeNull();
});

it('creates an independent root and only advances the expected unoccupied information ref', async () => {
  const { connector, binding, initial, git } = await connectedFixture();
  const target = connector.informationPublication(binding);
  const tree = new Map([['manifest.json', '{}']]);
  const message = 'Index repository';
  const head = await target.write(null, initial, tree, message);
  expect(git('show', '-s', '--format=%P', head)).toBe('');
  expect(await target.readTree(head)).toEqual(tree);
  await expect(target.write(null, initial, tree, message)).rejects.toThrow();
  const next = await target.write(head, initial, tree, message);
  expect((await target.commit(next)).parents).toEqual([head]);
  await expect(target.write(head, initial, tree, message)).rejects.toThrow();
  expect(git('rev-parse', 'HEAD')).toBe(initial);
  expect(git('status', '--porcelain')).toBe('');
  git('switch', '-q', 'software-factory-information');
  await expect(target.write(next, initial, tree, message)).rejects.toThrow();
  git('switch', '-q', 'main');
  git('branch', '-D', 'software-factory-information');
  await expect(target.write(next, initial, tree, message)).rejects.toThrow();
  expect(await target.head()).toBeNull();
});
