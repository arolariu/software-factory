import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { formatFor, languagePacks } from './catalog.js';
import { extractors } from './declarations.js';
import { packStore } from './packs.js';
import type { LanguagePack, SourceFile } from './types.js';

export async function seedFixture(root: string, selected: readonly LanguagePack[], release = languagePacks) {
  const store = packStore(root, async () => { throw new Error('Unexpected network'); }, release);
  const source = `${root}-seed`;
  await mkdir(source);
  try {
    for (const { name } of new Set(selected.flatMap(pack => pack.files))) {
      const dir = name.endsWith('.wasm') ? 'node_modules/@vscode/tree-sitter-wasm/wasm' : 'catalog/languages';
      await copyFile(join(dir, name), join(source, name));
    }
    await store.seed(selected, source, new AbortController().signal);
    return store;
  } finally {
    await rm(source, { recursive: true, force: true });
  }
}

let directory: string | undefined;
let prepared: ReturnType<typeof seedFixture> | undefined;
export function fixtureStore() {
  return prepared ??= mkdtemp(join(tmpdir(), 'syntax-')).then(root => {
    directory = root;
    return seedFixture(join(root, 'packs'), languagePacks);
  });
}

export async function extractDeclarations(file: SourceFile, text: string) {
  const signal = new AbortController().signal;
  const id = formatFor(file.path, languagePacks);
  const adapters = await extractors(languagePacks.filter(pack => pack.id === id), await fixtureStore(), signal);
  try {
    return await adapters.forPath(file.path).extract(file, text, signal);
  } finally {
    adapters.release();
  }
}

afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});
