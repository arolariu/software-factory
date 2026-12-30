import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const dist = realpathSync(process.argv[2]);
const name = '@vscode/tree-sitter-wasm';
const runtime = join(dist, 'node_modules', name);
assert.deepEqual(readdirSync(runtime).sort(), ['LICENSE', 'package.json', 'wasm']);
assert.deepEqual(readdirSync(join(runtime, 'wasm')).sort(), ['tree-sitter.js', 'tree-sitter.wasm']);
assert(!existsSync(join(dist, 'catalog')));
const require = createRequire(join(dist, 'server', 'main.js'));
assert.equal(require.resolve(name), join(runtime, 'wasm', 'tree-sitter.js'));
const { Parser, Language, Query } = require(name);
await Parser.init();

if (process.argv[3] === '--fixture') {
  // Only development and CI supply this test input, separately from the distribution.
  await import('./ts-loader.mjs');
  const { languagePacks, captureRules } = await import('../src/server/slices/repository-information/catalog.ts');
  const pack = languagePacks.find(pack => pack.id === 'typescript');
  const [grammar, rules] = pack.files;
  const bytes = readFileSync(join(import.meta.dirname, '../node_modules', name, 'wasm', grammar.name));
  const data = readFileSync(join(import.meta.dirname, '../catalog/languages', rules.name));
  assert.equal(hash('sha256', bytes), grammar.sha256);
  assert.equal(hash('sha256', data), rules.sha256);
  const language = await Language.load(bytes);
  assert.equal(language.abiVersion, pack.abi);
  const parser = new Parser().setLanguage(language);
  const query = new Query(language, captureRules(data.toString('utf8')).query);
  const tree = parser.parse('export class FixtureDeclaration {}');
  assert(query.captures(tree.rootNode).some(({ name, node }) => name === 'label' && node.text === 'FixtureDeclaration'));
  tree.delete();
  query.delete();
  parser.delete();
  console.log('Verified offline extraction of FixtureDeclaration.');
} else {
  assert(!existsSync(join(dist, '..', 'node_modules', name)), 'Development grammars in production modules');
}
