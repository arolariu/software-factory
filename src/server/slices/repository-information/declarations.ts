import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import TreeSitter, { type Language, type Node, type Query } from '@vscode/tree-sitter-wasm';
import { bound } from './inventory.js';
import { byteOffsets, evidenceIds, lexical, tokens } from './lexical.js';
import { sourceFormat } from './policy.js';
import type { ExtractedFile, SourceFile } from './types.js';

const javascript = ['class_declaration', 'method_definition', 'function_declaration', 'generator_function_declaration',
  'variable_declarator'];
const typescript = [...javascript, 'abstract_class_declaration', 'interface_declaration', 'enum_declaration',
  'type_alias_declaration', 'method_signature', 'abstract_method_signature', 'function_signature'];
const kinds = {
  javascript, typescript, tsx: typescript,
  csharp: ['class_declaration', 'interface_declaration', 'enum_declaration', 'struct_declaration',
    'record_declaration', 'namespace_declaration', 'method_declaration', 'constructor_declaration', 'property_declaration'],
  python: ['function_definition', 'class_definition'],
  go: ['type_spec', 'function_declaration', 'method_declaration'],
  rust: ['struct_item', 'enum_item', 'function_item', 'trait_item', 'function_signature_item', 'mod_item', 'type_item'],
  java: ['class_declaration', 'record_declaration', 'interface_declaration', 'enum_declaration',
    'constructor_declaration', 'method_declaration'],
};
type Format = keyof typeof kinds;
const modules = new Set(['typescript', 'tsx', 'javascript']);

export function validDeclaration(format: string, kind: string) {
  return Object.hasOwn(kinds, format) && kinds[format as Format].includes(kind);
}

function query(format: Format) {
  const declarations = kinds[format].map(type => `(${type} name: (_) @label)`);
  if (format === 'typescript' || format === 'tsx') declarations.push('(call_expression) @call');
  if (modules.has(format)) {
    for (const node of ['import_statement', 'export_statement']) {
      declarations.push(`(program (${node} source: (string . (string_fragment) @path .)))`);
    }
  }
  if (format === 'csharp') declarations.push('(file_scoped_namespace_declaration name: (_) @namespace)', '(invocation_expression) @call');
  return declarations.join('\n');
}

const directory = dirname(createRequire(import.meta.url).resolve('@vscode/tree-sitter-wasm'));
const languages = new Map<Format, Promise<{ grammar: Language; query: Query }>>();
let initialized: Promise<void> | undefined;

async function language(format: Format) {
  initialized ??= TreeSitter.Parser.init();
  await initialized;
  let loading = languages.get(format);
  if (!loading) {
    const name = format === 'csharp' ? 'c-sharp' : format;
    loading = TreeSitter.Language.load(join(directory, `tree-sitter-${name}.wasm`))
      .then(grammar => ({ grammar, query: new TreeSitter.Query(grammar, query(format)) }));
    languages.set(format, loading);
  }
  return loading;
}

const containers = new Set(['program', 'compilation_unit', 'export_statement', 'ambient_declaration',
  'class_body', 'declaration_list', 'interface_body', 'lexical_declaration', 'variable_declaration',
  'module', 'block', 'decorated_definition', 'source_file', 'type_declaration', 'enum_body', 'enum_body_declarations']);
const scopes = new Set(['class_declaration', 'abstract_class_declaration', 'interface_declaration', 'enum_declaration',
  'struct_declaration', 'record_declaration', 'namespace_declaration', 'class_definition', 'trait_item', 'mod_item', 'impl_item']);

function identifier(node: Node | null) {
  return node && /^[\p{L}_$][\p{L}\p{M}\p{N}_$.]{0,255}$/u.test(node.text) ? node.text : null;
}

const tsTypes = ['type_annotation', 'type_identifier', 'predefined_type', 'generic_type', 'type_arguments',
  'nested_type_identifier', 'identifier', 'array_type', 'union_type', 'intersection_type'];
const typeNodes: Record<Format, string[]> = {
  typescript: tsTypes, tsx: tsTypes, javascript: [],
  csharp: ['identifier', 'predefined_type', 'generic_name', 'type_argument_list', 'qualified_name',
    'nullable_type', 'array_type', 'array_rank_specifier'],
  python: ['type', 'identifier', 'attribute', 'generic_type', 'type_parameter'],
  go: ['type_identifier', 'slice_type', 'qualified_type', 'package_identifier', 'generic_type', 'type_arguments', 'type_elem'],
  rust: ['type_identifier', 'primitive_type', 'generic_type', 'type_arguments', 'reference_type', 'array_type'],
  java: ['type_identifier', 'integral_type', 'floating_point_type', 'boolean_type', 'generic_type', 'type_arguments',
    'array_type', 'scoped_type_identifier', 'dimensions'],
};

// Reject the whole annotation if any child is a value, comment or unfamiliar syntax.
function typeOnly(node: Node, format: Format): boolean {
  return typeNodes[format].includes(node.type) && node.namedChildren.every(child => child && typeOnly(child, format));
}

function parameterName(node: Node) {
  const label = node.type === 'typed_parameter' ? node.namedChild(0) :
    node.childForFieldName('name') ?? node.childForFieldName('pattern');
  return label?.type === 'identifier' ? identifier(label) ?? '?' : '?';
}

function parameter(node: Node | null, format: Format) {
  if (!node) return '?';
  if (node.type === 'identifier' || node.type === 'self') return identifier(node) ?? '?';
  const name = parameterName(node);
  const annotation = node.childForFieldName('type');
  if (!annotation) return name;
  const type = annotation.text.replace(/^:\s*/u, '');
  return /^[\p{L}\p{M}\p{N}_$.,<>?[\] |&]{1,256}$/u.test(type) && typeOnly(annotation, format) ? `${name}: ${type}` : name;
}

function enclosing(node: Node) {
  const names: string[] = [];
  const receiver = node.childForFieldName('receiver');
  if (receiver) {
    const type = receiver.namedChild(0)?.childForFieldName('type');
    const name = identifier(type?.type === 'pointer_type' ? type.namedChild(0) : type ?? null);
    if (!name) return null;
    names.push(name);
  }
  let depth = 0;
  for (let parent = node.parent; parent; parent = parent.parent) {
    bound('Syntax depth', 'items', ++depth, 64);
    if (containers.has(parent.type)) continue;
    if (!scopes.has(parent.type)) return null;
    const name = identifier(parent.childForFieldName(parent.type === 'impl_item' ? 'type' : 'name'));
    if (!name) return null;
    names.unshift(name);
  }
  return names;
}

function declaration(label: Node, namespace: string, output: ExtractedFile, format: Format, at: (index: number) => number) {
  const node = label.parent!;
  const name = identifier(label);
  const scope = enclosing(node);
  if (!scope || !name) return;
  const title = namespace + [...scope, name].join('.');
  bound('Declaration title', 'items', title.length, 1024);
  const params = node.childForFieldName('parameters');
  const args = params?.namedChildren.filter(p => p?.type !== 'comment').map(p => parameter(p, format));
  const signature = args ? `${title}(${args.join(', ')})` : title;
  bound('Declaration signature', 'items', signature.length, 4096);
  const start = at(label.startIndex), end = at(label.endIndex);
  const { path, blob } = output.file;
  const ids = evidenceIds(path, `${node.type}:${signature}`, blob, start, end);
  output.records.push({
    ...ids, start, end, title, signature, declarationKind: node.type, ...lexical(tokens(signature)),
    kind: 'declaration', language: format,
  });
  bound('Declarations', 'items', output.records.length, 4096);
}

function capture(root: Node, extractor: Query, format: Format, text: string, result: ExtractedFile) {
  const at = byteOffsets(text);
  const matches = extractor.captures(root, { matchLimit: 4096 });
  if (extractor.didExceedMatchLimit()) bound('Syntax matches', 'items', 4097, 4096);
  let namespace = '';
  for (const { name, node } of matches) {
    if (name === 'call') {
      result.calls = (result.calls ?? 0) + 1;
      bound('References', 'items', result.calls, 4096);
    } else if (name === 'namespace') {
      const label = identifier(node);
      if (label) namespace = `${label}.`;
    } else if (name === 'label') declaration(node, namespace, result, format, at);
    else if (/^\.\.?\//u.test(node.text) && !/[#?%\\]/u.test(node.text) && node.text.length <= 1024) {
      result.links.push({ kind: 'import', url: node.text, start: at(node.startIndex), end: at(node.endIndex) });
      bound('References', 'items', result.links.length, 4096);
    }
  }
}

export async function extractDeclarations(file: SourceFile, text: string): Promise<ExtractedFile> {
  const format = sourceFormat(file.path);
  if (!format || format === 'markdown') throw new Error('Unsupported language');
  const { grammar, query } = await language(format);
  const parser = new TreeSitter.Parser();
  const result: ExtractedFile = { file, records: [], links: [] };
  try {
    parser.setLanguage(grammar);
    const tree = parser.parse(text);
    if (!tree) throw new Error('Parsing interrupted');
    try {
      if (tree.rootNode.hasError) return { ...result, parseFailed: true };
      capture(tree.rootNode, query, format, text, result);
      return result;
    } finally {
      tree.delete();
    }
  } finally {
    parser.delete();
  }
}
