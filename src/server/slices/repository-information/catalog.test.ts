import { hash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import TreeSitter from '@vscode/tree-sitter-wasm';
import { expect, it } from 'vitest';
import { captureRules, formatFor, languagePacks } from './catalog.js';
import type { LanguagePack } from './types.js';

const wasm = 'node_modules/@vscode/tree-sitter-wasm/wasm';
const ruleText = (name: string) => readFileSync(join('catalog/languages', name), 'utf8');

async function capture(path: string, text: string, packs: readonly LanguagePack[], readRules = ruleText) {
  const id = formatFor(path, packs);
  const pack = packs.find(item => item.id === id);
  if (pack?.adapter !== 'tree-sitter') throw new Error('Not a grammar');
  const [grammar, rules] = pack.files;
  const bytes = readFileSync(join(wasm, grammar.name));
  const data = readRules(rules.name);
  expect(bytes.byteLength).toBe(grammar.bytes);
  expect(hash('sha256', bytes)).toBe(grammar.sha256);
  expect(Buffer.byteLength(data)).toBe(rules.bytes);
  expect(hash('sha256', data)).toBe(rules.sha256);
  const mappings = captureRules(data);
  expect(Boolean(mappings.imports)).toBe(pack.imports);
  await TreeSitter.Parser.init();
  const language = await TreeSitter.Language.load(bytes);
  expect(language.abiVersion).toBe(pack.abi);
  const { scopes, types, receiver, parameters: p, containers } = mappings;
  const nodes = [...containers, ...scopes.map(scope => scope.node), ...types, ...p.skip, ...p.direct, ...p.first,
    ...p.identifiers, receiver?.unwrap];
  const fields = [...scopes.map(scope => scope.field), p.field, ...p.names, p.type, receiver?.field, receiver?.type];
  expect(nodes.filter(node => node && !language.idForNodeType(node, true))).toEqual([]);
  expect(fields.filter(field => field && !language.fieldIdForName(field))).toEqual([]);
  const query = new TreeSitter.Query(language, mappings.query);
  const parser = new TreeSitter.Parser().setLanguage(language);
  const tree = parser.parse(text)!;
  try {
    expect(tree.rootNode.hasError).toBe(false);
    return query.captures(tree.rootNode).map(({ name, node }) => [name, node.text]);
  } finally {
    tree.delete();
    parser.delete();
    query.delete();
  }
}

it('registers an extra suffix and captures declarations without a core edit', async () => {
  const python = languagePacks.find(pack => pack.id === 'python');
  if (python?.adapter !== 'tree-sitter') throw new Error('Missing grammar');
  const data = JSON.stringify({ ...JSON.parse(ruleText('python.json')), declarations: [{ node: 'assignment', field: 'left' }] });
  const rules = { name: 'extra.json', source: 'fixture', revision: 'local', url: 'fixture:extra.json',
    license: 'UNLICENSED', bytes: Buffer.byteLength(data), sha256: hash('sha256', data) };
  const extra: LanguagePack = { ...python, id: 'extra', label: 'Extra', suffixes: ['.extra'], files: [python.files[0], rules] };
  const packs = [...languagePacks, extra];
  expect(formatFor('a.extra', languagePacks)).toBeNull();
  expect(formatFor('a.extra', packs)).toBe('extra');
  expect(await capture('a.extra', 'item = 1', packs, name => name === rules.name ? data : ruleText(name)))
    .toEqual([['label', 'item']]);
});

it('keeps Markdown local, screens suffix case and recognizes each JavaScript variant', () => {
  expect(formatFor('docs/README.MD', languagePacks)).toBe('markdown');
  expect(formatFor('src/test.TS', languagePacks)).toBeNull();
  expect(formatFor('src/file.js/binary', languagePacks)).toBeNull();
  for (const ext of ['js', 'jsx', 'mjs', 'cjs']) expect(formatFor(`file.${ext}`, languagePacks)).toBe('javascript');
});

it('rejects ambiguous format identities and unsafe suffixes before lookup', () => {
  const pack = languagePacks[0]!;
  for (const patch of [{ id: pack.id, suffixes: ['.other'] }, { id: 'other' }, { id: 'bad', suffixes: ['../file'] },
    { id: 'empty', suffixes: [] }, { id: '__proto__', suffixes: ['.extra'] }]) {
    expect(() => formatFor('unknown', [...languagePacks, { ...pack, ...patch }])).toThrow();
  }
});

it('rejects raw queries, unsafe or ambiguous node mappings and oversized rules', () => {
  const data = JSON.parse(ruleText('python.json'));
  const node = { node: 'class_definition', field: 'name' };
  for (const patch of [
    { query: '(_) @label' }, { scopes: [{ ...node, field: 'name: (_) @path' }] },
    { declarations: [{ ...node, node: 'a) @label (b' }] }, { declarations: [node, { ...node, field: 'type' }] },
    { containers: ['class_definition'] }, { types: ['__proto__'] }, { parameters: { ...data.parameters, type: '*' } },
    { imports: { instructions: 'run' } },
  ]) expect(() => captureRules(JSON.stringify({ ...data, ...patch }))).toThrow();
  expect(() => captureRules(' '.repeat(16_384) + JSON.stringify(data))).toThrow();
});

it.each([
  ['a.ts', 'import "./a.ts"; export function Item() {}', [['path', './a.ts'], ['label', 'Item']]],
  ['a.tsx', 'function Item() { return <b/> }', [['label', 'Item']]],
  ['a.js', 'export * from "./b.js"; class Item {}', [['path', './b.js'], ['label', 'Item']]],
  ['a.cs', 'namespace Shop; class Item {}', [['namespace', 'Shop'], ['label', 'Item']]],
  ['a.py', 'class Item: pass', [['label', 'Item']]],
  ['a.go', 'package p\ntype Item struct {}\n', [['label', 'Item']]],
  ['a.rs', 'struct Item {}', [['label', 'Item']]],
  ['a.java', 'class Item {}', [['label', 'Item']]],
] as const)('compiles the pinned mappings and captures structural names in %s offline', async (path, text, expected) => {
  expect(await capture(path, text, languagePacks)).toEqual(expected);
});
