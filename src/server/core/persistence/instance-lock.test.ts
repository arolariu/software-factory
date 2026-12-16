import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { InstanceLockError, lockDataDirectory } from './instance-lock.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('enforces exclusive locking, allows re-locking after release, and rethrows non-lock errors', () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-lock-'));
  roots.push(root);

  const release = lockDataDirectory(root);
  try {
    expect(() => lockDataDirectory(root)).toThrow(InstanceLockError);
  } finally {
    release();
  }

  const releaseAgain = lockDataDirectory(root);
  releaseAgain();

  expect(() => lockDataDirectory(join(root, 'does-not-exist'))).toThrow();
  expect(() => lockDataDirectory(join(root, 'does-not-exist'))).not.toThrow(InstanceLockError);
});
