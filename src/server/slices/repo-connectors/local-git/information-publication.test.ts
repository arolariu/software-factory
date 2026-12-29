import { cpSync, renameSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import * as localGit from './git.js';
import { connectedFixture } from './fixtures.test-helper.js';

vi.setConfig({ testTimeout: 300_000 });

vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, writeFile: vi.fn(fs.writeFile) };
});

it.each(['temporary file', 'update-index', 'write-tree'])('never writes objects into a root replaced after %s', async step => {
  const { connector, binding, initial, root, git } = await connectedFixture();
  const target = connector.informationPublication(binding);
  let objects: string | undefined;
  function replace() {
    renameSync(root, `${root}-retired`);
    cpSync(`${root}-retired`, root, { recursive: true });
    objects = git('count-objects');
  }
  const run = localGit.gitText;
  const commands = vi.spyOn(localGit, 'gitText').mockImplementation(async (cwd, args, options) => {
    const result = await run(cwd, args, options);
    if (args[0] === step) replace();
    return result;
  });
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(writeFile).mockImplementationOnce(async (...args) => {
    await fs.writeFile(...args);
    if (step === 'temporary file') replace();
  });
  try {
    await expect(target.write(null, initial, new Map([['manifest.json', '{}']]), 'Index repository'))
      .rejects.toMatchObject({ code: 'LOCAL_GIT_CHANGED' });
    expect(git('count-objects')).toBe(objects);
  } finally { commands.mockRestore(); vi.mocked(writeFile).mockReset(); }
});

it('batches information reads and writes only changed blobs in a private index', async () => {
  const { connector, binding, initial, git } = await connectedFixture();
  const target = connector.informationPublication(binding);
  const files = new Map([['schema.json', '{}'], ['manifest.json', 'previous'],
    ['records/0000.json', 'record\n'], ['records/0001.json', 'discarded']]);
  const head = await target.write(null, initial, files, 'index');
  const read = vi.spyOn(localGit, 'gitBytes');
  const write = vi.spyOn(localGit, 'gitText');
  try {
    const previous = await target.readTree(head);
    expect(previous).toEqual(files);
    expect(read.mock.calls.filter(([, args]) => args.includes('cat-file'))).toHaveLength(1);
    files.delete('records/0001.json');
    files.set('manifest.json', 'updated');
    const next = await target.write(head, initial, files, 'reindex', previous);
    const writes = write.mock.calls.filter(([, args]) => args.includes('hash-object'));
    expect(writes).toHaveLength(1);
    expect(String(writes[0]![2]?.input).trim().split('\n')).toHaveLength(1);
    expect(await target.readTree(next)).toEqual(files);
    expect(git('rev-parse', `${next}:records/0000.json`)).toBe(git('rev-parse', `${head}:records/0000.json`));
    expect(git('status', '--porcelain')).toBe('');
  } finally { read.mockRestore(); write.mockRestore(); }
});

it('refuses to commit a prepared ref after the owner disconnects during preparation', async () => {
  const { connector, binding, initial, owner, connectionId, git } = await connectedFixture();
  const target = connector.informationPublication(binding);
  const write = target.write(null, initial, new Map([['manifest.json', '{}']]), 'Index repository');
  connector.disconnect(connectionId, owner);
  await expect(write).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(git('branch', '--list', 'software-factory-information')).toBe('');
  await expect(target.head()).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await expect(target.readTree(initial)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
});

it.each(['main', 'software-factory-information'])('atomically refuses a late race on %s', async branch => {
  const { connector, binding, initial, git } = await connectedFixture();
  const target = connector.informationPublication(binding);
  const files = new Map([['manifest.json', '{}']]);
  const head = await target.write(null, initial, files, 'index');
  const other = git('commit-tree', 'HEAD^{tree}', '-p', initial, '-m', 'race');
  const run = localGit.gitText;
  const commands = vi.spyOn(localGit, 'gitText').mockImplementation(async (cwd, args, options) => {
    if (args[0] === 'update-ref') git('update-ref', `refs/heads/${branch}`, other);
    return run(cwd, args, options);
  });
  const dispatch = vi.fn();
  try {
    await expect(target.write(head, initial, files, 'index', files, dispatch)).rejects.toThrow();
    expect(dispatch).not.toHaveBeenCalled();
    expect(await target.head()).toBe(branch === 'main' ? head : other);
  } finally { commands.mockRestore(); }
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
