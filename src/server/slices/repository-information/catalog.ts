import Type from 'typebox';
import Value from 'typebox/value';
import { nullable, strictObject } from '../../../shared/core/schemas.js';
import type { InformationManifestDto } from '../../../shared/slices/repository-information/manifest.js';
import type { LanguagePack, PackFile } from './types.js';

function grammar(language: string, bytes: number, sha256: string): PackFile {
  const name = `tree-sitter-${language}.wasm`;
  const source = '@vscode/tree-sitter-wasm', revision = '0.3.1';
  return Object.freeze({ name, source, revision, bytes, sha256, license: 'MIT',
    url: `https://cdn.jsdelivr.net/npm/${source}@${revision}/wasm/${name}` });
}

function rules(language: string, bytes: number, sha256: string): PackFile {
  const name = `${language}.json`;
  const source = 'arolariu/software-factory', revision = '141d79a89d51809b2bd11c9a6913eb4a578ff710';
  return Object.freeze({ name, source, revision, bytes, sha256, license: 'UNLICENSED',
    url: `https://raw.githubusercontent.com/${source}/${revision}/catalog/languages/${name}` });
}

function validateFormats(packs: readonly LanguagePack[]) {
  const ids = new Set<string>(), suffixes = new Set<string>();
  for (const { id, suffixes: extensions } of packs) {
    if (!/^(?!constructor$|prototype$)[a-z][a-z0-9-]{0,31}$/u.test(id) || ids.has(id) || !extensions.length) {
      throw new Error('Invalid or duplicate language pack');
    }
    ids.add(id);
    for (const extension of extensions) {
      if (!/^\.[a-z0-9]{1,32}$/u.test(extension) || suffixes.has(extension)) {
        throw new Error('Invalid or duplicate language suffix');
      }
      suffixes.add(extension);
    }
  }
}

function release(packs: LanguagePack[]) {
  validateFormats(packs);
  for (const pack of packs) {
    Object.freeze(pack.files);
    Object.freeze(pack.suffixes);
    Object.freeze(pack);
  }
  return Object.freeze(packs);
}

const syntax = { adapter: 'tree-sitter', version: 1, ignoreCase: false } as const;
const tsRules = rules('typescript', 1775, '6e4fb9a52a2566c66cc1198db592e60d580a8d59397613a70a67e5c35187ce00');

export const languagePacks: readonly LanguagePack[] = release([
  { id: 'markdown', label: 'Markdown', suffixes: ['.md'], adapter: 'markdown', version: 4,
    ignoreCase: true, imports: false, files: [] },
  { ...syntax, id: 'typescript', label: 'TypeScript', suffixes: ['.ts'], abi: 14, imports: true, files: [
    grammar('typescript', 1413849, '778025db5a8be0e70f8ccc3671e486dfeddd048c25d9e8a70c26de2e1bf6f97d'),
    tsRules,
  ] },
  { ...syntax, id: 'tsx', label: 'TSX', suffixes: ['.tsx'], abi: 14, imports: true, files: [
    grammar('tsx', 1445638, '79e5da75ea62855a0cd67177685f0164eac87d5f630b3cbe1e0a099751ad30f8'),
    tsRules,
  ] },
  { ...syntax, id: 'javascript', label: 'JavaScript', suffixes: ['.js', '.jsx', '.mjs', '.cjs'], abi: 15, imports: true, files: [
    grammar('javascript', 411770, '5fb488d0cabb4775a594bab85682de5ad6ce83c0d6ac997a9f82dd084d571240'),
    rules('javascript', 922, '9113b69212b056d1f2bab80738ed38725603cd9e982416dc33abb9c15a3e5034'),
  ] },
  { ...syntax, id: 'csharp', label: 'C#', suffixes: ['.cs'], abi: 15, imports: false, files: [
    grammar('c-sharp', 5103332, 'd12d85996c25957b4c1b71e26db2d7cc8a294997b60642e9c2a3b031b2c66dd3'),
    rules('csharp', 1466, '5e51e451384c8ed2b1896462a036112d404c68c9358c04121a48941ff22e6084'),
  ] },
  { ...syntax, id: 'python', label: 'Python', suffixes: ['.py'], abi: 15, imports: false, files: [
    grammar('python', 457883, '16108b50df4ee9a30168794252ab55e7c93bfc5765d7fa0aa3e335752c515f47'),
    rules('python', 614, 'f0b75a8b949fdb7b7696b11137b740beec8d110796bce6a3017bcc49c6171ff2'),
  ] },
  { ...syntax, id: 'go', label: 'Go', suffixes: ['.go'], abi: 15, imports: false, files: [
    grammar('go', 217182, '9504573f352b20be7f2f1911754d710622aedc15afff16d5ed8fb5645681aee7'),
    rules('go', 712, '7627b32ebc119e793b1b1f5404458470229a1bd6f6121e1895f77defc25be7b1'),
  ] },
  { ...syntax, id: 'rust', label: 'Rust', suffixes: ['.rs'], abi: 15, imports: false, files: [
    grammar('rust', 1113644, '0dac14947cb04d94466e3df659f80a4e264c216a60b3eda175eae4cf12ed7a8d'),
    rules('rust', 999, '37240fd03fd6f1eb3de8297da4ab70f1fa5a875c93c38f7d8b1dc2977d98a16c'),
  ] },
  { ...syntax, id: 'java', label: 'Java', suffixes: ['.java'], abi: 14, imports: false, files: [
    grammar('java', 414641, '4fdeac4ca6ca089f06c6f7e562abcac1733cd465728cc7031ebb73c2019122c4'),
    rules('java', 1162, '9e7117cce2de391d58527d45e0a43adb2b6ba45f31bdc79eeb48c7b1afba602c'),
  ] },
]);

export function formatFor(path: string, packs: readonly LanguagePack[]): string | null {
  if (packs !== languagePacks) validateFormats(packs);
  const suffix = path.slice(path.lastIndexOf('.'));
  return packs.find(pack => pack.suffixes.includes(pack.ignoreCase ? suffix.toLowerCase() : suffix))?.id ?? null;
}

export function packIdentities(packs: readonly LanguagePack[]): InformationManifestDto['indexMetadata']['packs'] {
  return packs.map(pack => {
    const { id, version, adapter } = pack;
    return adapter === 'markdown' ? { id, version, adapter } :
      { id, version, adapter, abi: pack.abi, grammarDigest: pack.files[0].sha256, rulesDigest: pack.files[1].sha256 };
  }).sort((a, b) => a.id < b.id ? -1 : 1);
}

const symbol = Type.String({ pattern: '^(?!constructor$|prototype$)[a-z][a-z0-9_]{0,63}$' });
const symbols = (minItems = 0) => Type.Array(symbol, { minItems, maxItems: 64, uniqueItems: true });
const label = strictObject({ node: symbol, field: symbol });
const schema = strictObject({
  version: Type.Literal(1),
  declarations: Type.Array(label, { minItems: 1, maxItems: 64 }),
  containers: symbols(1),
  scopes: Type.Array(label, { maxItems: 64 }),
  namespace: nullable(label),
  receiver: nullable(strictObject({ field: symbol, type: symbol, unwrap: symbol })),
  parameters: strictObject({
    field: symbol, skip: symbols(), direct: symbols(), first: symbols(),
    names: symbols(1), identifiers: symbols(1), type: nullable(symbol),
  }),
  types: symbols(),
  imports: nullable(strictObject({
    root: symbol, statements: symbols(1), field: symbol, literal: symbol, fragment: symbol,
  })),
});

function distinct(nodes: string[]) {
  if (new Set(nodes).size !== nodes.length) throw new Error('Ambiguous capture rules');
}

/** Only validated grammar symbols enter fixed query templates, never a query from the pack. */
export function captureRules(text: string) {
  if (Buffer.byteLength(text) > 16_384) throw new Error('Oversized capture rules');
  const data: unknown = JSON.parse(text);
  if (!Value.Check(schema, data)) throw new Error('Invalid capture rules');
  const { declarations, namespace, imports, scopes, containers, parameters } = data;
  distinct([...declarations.map(item => item.node), ...(namespace ? [namespace.node] : [])]);
  distinct([...containers, ...scopes.map(item => item.node)]);
  distinct([...parameters.direct, ...parameters.first, ...parameters.skip]);
  const patterns = declarations.map(({ node, field }) => `(${node} ${field}: (_) @label)`);
  if (namespace) patterns.push(`(${namespace.node} ${namespace.field}: (_) @namespace)`);
  if (imports) {
    const { root, statements, field, literal, fragment } = imports;
    for (const statement of statements) {
      patterns.push(`(${root} (${statement} ${field}: (${literal} . (${fragment}) @path .)))`);
    }
  }
  return { ...data, query: patterns.join('\n') };
}
