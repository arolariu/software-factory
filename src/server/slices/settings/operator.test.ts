import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { openDatabase } from '../../core/persistence/open.js';
import { issueOperatorCode } from './operator.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('rejects issuing a setup code when the database schema is not current', () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-operator-'));
  roots.push(root);
  const db = openDatabase(join(root, 'factory.sqlite'));
  db.close();

  expect(() => issueOperatorCode(root, 'https://factory.example', true))
    .toThrow('Start the current Factory image before issuing a setup code.');
});
