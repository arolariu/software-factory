import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';

// Credentials often come as JSON, so only fences and data for tests may use it.
const source = /^fence\.json$|\.(?:css|html|sql|svelte|ts|test\.json)$/;

let tree: string | undefined;

afterEach(() => {
  if (tree) rmSync(tree, { recursive: true });
  tree = undefined;
});

/** What doesn't belong in `srcDir`. The image build takes the whole folder, so nothing else would notice. */
function strayFiles(srcDir: string): string[] {
  return readdirSync(srcDir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory() && entry.name !== '.DS_Store' && !source.test(entry.name))
    .map((entry) => relative(srcDir, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .sort()
    .map((path) => `src/${path} isn't a file the build uses. Delete it or move it out of src/.`);
}

it('holds only files the build uses', () => {
  expect(strayFiles(resolve(import.meta.dirname, '../..'))).toEqual([]);
});

it('names stray files and secrets', () => {
  tree = mkdtempSync(join(tmpdir(), 'factory-source-files-'));
  for (const file of [
    'server/main.ts', 'server/schema.test.json', 'server/slices/runs/fence.json',
    'server/.env', 'server/service-account.json', 'web/notes.txt', 'web/.DS_Store',
  ]) {
    mkdirSync(dirname(join(tree, file)), { recursive: true });
    writeFileSync(join(tree, file), '');
  }
  expect(strayFiles(tree)).toEqual([
    "src/server/.env isn't a file the build uses. Delete it or move it out of src/.",
    "src/server/service-account.json isn't a file the build uses. Delete it or move it out of src/.",
    "src/web/notes.txt isn't a file the build uses. Delete it or move it out of src/.",
  ]);
});

it('registers every migration, because the build ships the whole folder', () => {
  const folder = resolve(import.meta.dirname, 'persistence/migrations');
  const registered = readFileSync(`${folder}.ts`, 'utf8');
  const forgotten = readdirSync(folder).filter((file) => file.endsWith('.sql') && !registered.includes(`'${file}'`));
  expect(forgotten, 'Add it to migrations.ts or delete it').toEqual([]);
});
