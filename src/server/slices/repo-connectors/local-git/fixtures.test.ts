import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { localFixture, localInstance } from './fixtures.js';
import * as repository from './repository.js';

function scratchDirectory() {
  const root = mkdtempSync(join(tmpdir(), 'sf-seed-'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return root;
}

it('closes the supplied database even when its temporary directory cannot be created', () => {
  const missing = join(scratchDirectory(), 'missing');
  const db = openMigratedTestDb();
  onTestFinished(() => {
    try { expect(db.open).toBe(false); } finally { if (db.open) db.close(); }
  });
  for (const key of ['TMP', 'TEMP', 'TMPDIR']) vi.stubEnv(key, missing);
  expect(() => localInstance(db)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
});

it('never publishes a repository template after failed inspection', async () => {
  const root = scratchDirectory();
  for (const key of ['TMP', 'TEMP', 'TMPDIR']) vi.stubEnv(key, root);
  const inspect = vi.spyOn(repository, 'inspectLocalRepository').mockRejectedValueOnce(new Error('Inspection failed'));
  try {
    await expect(localFixture(openMigratedTestDb())).rejects.toThrow('Inspection failed');
    expect(readdirSync(root).filter(name => name.startsWith('factory-repo-template-'))).toEqual([]);
  } finally { inspect.mockRestore(); }
}, 30_000);
