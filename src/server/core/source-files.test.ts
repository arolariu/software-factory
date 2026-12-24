import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';

const kinds = ['.css', '.html', '.json', '.sql', '.svelte', '.ts'];

let tree: string | undefined;

afterEach(() => {
  if (tree) rmSync(tree, { recursive: true });
  tree = undefined;
});

/** What doesn't belong in `srcDir`. The container takes the whole folder, so nothing else would notice. */
function strayFiles(srcDir: string): string[] {
  return readdirSync(srcDir, { recursive: true, withFileTypes: true }).flatMap((entry) => {
    const path = relative(srcDir, join(entry.parentPath, entry.name)).replaceAll('\\', '/');
    if (path === 'web/public') return ['src/web/public/ would be served to anyone who can open the portal. Delete it.'];
    if (entry.isDirectory() || path.startsWith('web/public/') || entry.name === '.DS_Store') return [];
    if (!entry.name.startsWith('.') && kinds.includes(extname(entry.name))) return [];
    return [`src/${path} isn't a file the build uses. Delete it or move it out of src/.`];
  }).sort();
}

it('holds only files the build uses', () => {
  expect(strayFiles(resolve(import.meta.dirname, '../..'))).toEqual([]);
});

it('names stray files, secrets and a public folder', () => {
  tree = mkdtempSync(join(tmpdir(), 'factory-source-files-'));
  for (const file of ['server/main.ts', 'server/.env', 'web/notes.txt', 'web/public/app.html', 'web/.DS_Store']) {
    mkdirSync(dirname(join(tree, file)), { recursive: true });
    writeFileSync(join(tree, file), '');
  }
  expect(strayFiles(tree)).toEqual([
    "src/server/.env isn't a file the build uses. Delete it or move it out of src/.",
    "src/web/notes.txt isn't a file the build uses. Delete it or move it out of src/.",
    'src/web/public/ would be served to anyone who can open the portal. Delete it.',
  ]);
});
