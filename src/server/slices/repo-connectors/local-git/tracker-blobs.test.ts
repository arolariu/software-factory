import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { localFixture } from './fixtures.js';
import * as commands from './git.js';
import { readBlobGroup } from './tracker-blobs.js';

it('returns exact bytes in request order including repeats', async () => {
  const { git, repo, root } = await localFixture(openMigratedTestDb());
  const binary = Buffer.from([0, 10, 255, 10]);
  writeFileSync(join(root, 'binary'), binary);
  writeFileSync(join(root, 'empty'), '');
  const id = git('hash-object', '-w', 'binary');
  const empty = git('hash-object', '-w', 'empty');
  const spy = vi.spyOn(commands, 'gitBytes');
  try {
    const blobs = await readBlobGroup(repo, [id, empty, id]);
    expect(blobs).toEqual([binary, Buffer.alloc(0), binary]);
    expect(spy).toHaveBeenCalledTimes(1);
    blobs[0]![0] = 1;
    expect(blobs[2]).toEqual(binary);
    expect(await readBlobGroup(repo, [id])).toEqual([binary]);
    await expect(readBlobGroup(repo, [empty, id], AbortSignal.abort())).rejects.toMatchObject({
      code: 'LOCAL_GIT_UNAVAILABLE',
    });
  } finally { spy.mockRestore(); }
}, 30_000);

it('never accepts a partial group or reads unvalidated object names', async () => {
  const { repo } = await localFixture(openMigratedTestDb());
  const a = 'a'.repeat(40), b = 'b'.repeat(40);
  const spy = vi.spyOn(commands, 'gitBytes');
  try {
    for (const names of [[], [a, b, a, b, a], ['HEAD'], [a, `${b}\n${a}`]]) {
      await expect(readBlobGroup(repo, names)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    }
    expect(spy).not.toHaveBeenCalled();
    const first = `${a} blob 1\nx\n`;
    const last = `${b} blob 0\n\n`;
    for (const reply of [
      '', `${a} missing\n`, `${a} tree 1\nx\n${last}`, `${a} blob 1x\nx\n${last}`,
      `${a} blob 1\nx!${last}`, `${a} blob 9\nx`, last + first, first, first + last + '!',
      `${a} blob 524289\n${'x'.repeat(524289)}\n${last}`,
    ]) {
      spy.mockResolvedValueOnce(Buffer.from(reply));
      await expect(readBlobGroup(repo, [a, b])).rejects.toMatchObject({ code: 'LOCAL_GIT_UNAVAILABLE' });
    }
    spy.mockResolvedValueOnce(Buffer.from(`${a} blob 524288\n${'x'.repeat(524288)}\n${last}`));
    expect((await readBlobGroup(repo, [a, b])).map(bytes => bytes.length)).toEqual([524288, 0]);
  } finally { spy.mockRestore(); }
}, 30_000);
