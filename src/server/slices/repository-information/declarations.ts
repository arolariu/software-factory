import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import TreeSitter, { type Language, type Node } from '@vscode/tree-sitter-wasm';
import { evidenceIds, terms } from './lexical.js';
import type { ExtractedFile, SourceFile } from './types.js';

const directory = dirname(createRequire(import.meta.url).resolve('@vscode/tree-sitter-wasm'));
const languages = new Map<string, Promise<Language>>();
let initialized: Promise<void> | undefined;

async function language(name: string) {
  initialized ??= TreeSitter.Parser.init();
  await initialized;
  let loading = languages.get(name);
  if (!loading) {
    loading = TreeSitter.Language.load(join(directory, `tree-sitter-${name}.wasm`));
    languages.set(name, loading);
  }
  return loading;
}

const containers = new Set(['program', 'compilation_unit', 'export_statement', 'ambient_declaration',
  'class_body', 'declaration_list', 'interface_body', 'lexical_declaration', 'variable_declaration']);
const declarations = new Set(['class_declaration', 'abstract_class_declaration', 'interface_declaration',
  'enum_declaration', 'struct_declaration', 'record_declaration', 'namespace_declaration', 'type_alias_declaration',
  'method_declaration', 'constructor_declaration', 'property_declaration', 'function_declaration',
  'method_definition', 'method_signature', 'function_signature', 'variable_declarator']);

function identifier(node: Node | null) {
  return node && /^[\p{L}_$][\p{L}\p{N}_$.]{0,255}$/u.test(node.text) ? node.text : null;
}

function parameter(node: Node | null) {
  if (!node) return '?';
  const name = identifier(node.childForFieldName('name') ?? node.childForFieldName('pattern')) ?? '?';
  const annotation = node.childForFieldName('type');
  if (!annotation || annotation.descendantsOfType(['literal_type', 'integer_literal', 'boolean_literal']).length) return name;
  const type = annotation.text.replace(/^:\s*/u, '');
  return type && /^[\p{L}\p{N}_$.,<>?[\] |&]{1,256}$/u.test(type) ? `${name}: ${type}` : name;
}

function visit(node: Node, scope: string, output: ExtractedFile, text: string, depth = 0) {
  if (depth > 64) throw new Error('LIMIT_EXCEEDED');
  if (containers.has(node.type)) {
    let prefix = scope;
    for (const child of node.namedChildren) {
      if (!child) continue;
      if (child.type === 'file_scoped_namespace_declaration') {
        const namespace = identifier(child.childForFieldName('name'));
        if (namespace) prefix = `${namespace}.`;
      } else visit(child, prefix, output, text, depth + 1);
    }
    return;
  }
  if (!declarations.has(node.type)) return;
  const label = node.childForFieldName('name');
  const name = identifier(label);
  if (!label || !name) return;
  const title = scope + name;
  const params = node.childForFieldName('parameters');
  const args = params?.namedChildren.filter(p => p?.type !== 'comment').map(parameter);
  const signature = args ? `${title}(${args.join(', ')})` : title;
  const start = Buffer.byteLength(text.slice(0, label.startIndex));
  const end = start + Buffer.byteLength(name);
  const { path, blob } = output.file;
  const ids = evidenceIds(path, `${node.type}:${signature}`, blob, start, end);
  output.records.push({
    ...ids, start, end, title, signature, declarationKind: node.type, terms: terms(signature),
    kind: 'declaration', language: path.endsWith('.cs') ? 'csharp' : 'typescript',
  });
  output.inputs.push(signature);
  const body = node.childForFieldName('body');
  if (body && containers.has(body.type)) visit(body, `${title}.`, output, text, depth + 1);
}

export async function extractDeclarations(file: SourceFile, text: string): Promise<ExtractedFile> {
  const grammar = await language(file.path.endsWith('.cs') ? 'c-sharp' : file.path.endsWith('.tsx') ? 'tsx' : 'typescript');
  const parser = new TreeSitter.Parser();
  const result: ExtractedFile = { file, records: [], inputs: [], links: [] };
  try {
    parser.setLanguage(grammar);
    const tree = parser.parse(text);
    if (!tree) throw new Error('Parsing interrupted');
    try {
      if (tree.rootNode.hasError) return { ...result, parseFailed: true };
      visit(tree.rootNode, '', result, text);
      return result;
    } finally {
      tree.delete();
    }
  } finally {
    parser.delete();
  }
}
