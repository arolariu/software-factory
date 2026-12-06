import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { loadOrInitializeVaultKey } from './vault-key.js';

const roots: string[] = [];
afterEach(() => {
  vi.resetModules();
  vi.doUnmock('node:fs');
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('rejects a non-file key path and non-private permissions on POSIX platforms', () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-vault-key-'));
  roots.push(root);

  const dirPath = join(root, 'key-dir');
  mkdirSync(dirPath);
  expect(() => loadOrInitializeVaultKey(dirPath, true)).toThrow('not a private file');

  const keyPath = join(root, 'vault.key');
  writeFileSync(keyPath, Buffer.alloc(32, 7));
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  try {
    // On Windows fs mode bits are 0o666 so (mode & 0o077) !== 0; on POSIX set mode explicitly if needed.
    if (process.platform === 'linux') {
      expect(() => loadOrInitializeVaultKey(keyPath, true)).toThrow('not a private file');
    }
  } finally {
    if (original) Object.defineProperty(process, 'platform', original);
  }
});

it('handles concurrent key creation races and propagates unexpected link errors', async () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-vault-race-'));
  roots.push(root);
  const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');

  // Case 1: another process creates the key right before linkSync -> linkSync throws EEXIST, existsSync(path) is true -> reads winner's key
  const winnerKey = Buffer.alloc(32, 9);
  const racePath = join(root, 'race.key');
  let linkBehavior: 'race' | 'error' = 'race';
  vi.doMock('node:fs', () => ({
    ...actualFs,
    linkSync: (_existingPath: string, newPath: string) => {
      if (linkBehavior === 'race') {
        actualFs.writeFileSync(newPath, winnerKey, { mode: 0o600 });
        throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      }
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    },
  }));
  const mod = await import('./vault-key.js');
  expect(mod.loadOrInitializeVaultKey(racePath, false)).toEqual(winnerKey);

  // Case 2: linkSync fails and target still does not exist -> rethrows error
  linkBehavior = 'error';
  const failPath = join(root, 'fail.key');
  expect(() => mod.loadOrInitializeVaultKey(failPath, false)).toThrow('EPERM');
});
