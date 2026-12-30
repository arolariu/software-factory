import TreeSitter, { type Language, type Node, type Query } from '@vscode/tree-sitter-wasm';
import { captureRules, formatFor } from './catalog.js';
import { extractDocument } from './documents.js';
import { bound } from './inventory.js';
import { byteOffsets, evidenceIds, lexical, tokens } from './lexical.js';
import type { ExtractedFile, InformationDeps, LanguagePack, PackFile, PassageBudget, SourceFile } from './types.js';

type Rules = ReturnType<typeof captureRules>;
interface Extractor {
  extract(file: SourceFile, text: string, signal: AbortSignal): Promise<ExtractedFile>;
}

function identifier(node: Node | null) {
  return node && /^[\p{L}_$][\p{L}\p{M}\p{N}_$.]{0,255}$/u.test(node.text) ? node.text : null;
}

function namespaceName(node: Node, rules: Rules, depth = 1): string | null {
  bound('Syntax depth', 'items', depth, 64);
  if (!node.childCount) return identifier(node);
  if (!rules.types.includes(node.type)) return null;
  const parts = node.children.filter(child => !child?.isExtra);
  if (parts.length !== 3 || !parts[0] || parts[1]?.type !== '.' || !parts[2]) return null;
  const left = namespaceName(parts[0], rules, depth + 1);
  const right = namespaceName(parts[2], rules, depth + 1);
  return left && right ? `${left}.${right}` : null;
}

// A nested value, comment or unfamiliar syntax invalidates the whole annotation.
function typeOnly(node: Node, rules: Rules, depth = 1): boolean {
  bound('Syntax depth', 'items', depth, 64);
  return rules.types.includes(node.type) && node.namedChildren.every(child => child && typeOnly(child, rules, depth + 1));
}

function parameterNames(node: Node, rules: Rules['parameters']) {
  const labels = rules.first.includes(node.type) ? [node.namedChild(0)] :
    rules.names.map(field => node.childrenForFieldName(field)).find(group => group.length) ?? [null];
  return labels.map(label => label && rules.identifiers.includes(label.type) ? identifier(label) ?? '?' : '?');
}

function parameterGroup(node: Node, rules: Rules) {
  const { parameters } = rules;
  if (parameters.direct.includes(node.type)) return [identifier(node) ?? '?'];
  const names = parameterNames(node, parameters);
  const annotation = parameters.type && node.childForFieldName(parameters.type);
  if (!annotation) return names;
  const type = annotation.text.replace(/^:\s*/u, '');
  if (!/^[\p{L}\p{M}\p{N}_$.,<>?[\] |&]{1,256}$/u.test(type) || !typeOnly(annotation, rules)) return names;
  bound('Declaration signature', 'items', names.length * (type.length + 2), 4096);
  return names.map(name => `${name}: ${type}`);
}

function enclosing(node: Node, { receiver, scopes, containers }: Rules) {
  const names: string[] = [];
  const target = receiver && node.childForFieldName(receiver.field);
  if (target && receiver) {
    const type = target.namedChild(0)?.childForFieldName(receiver.type);
    const name = identifier(type?.type === receiver.unwrap ? type.namedChild(0) : type ?? null);
    if (!name) return null;
    names.push(name);
  }
  let depth = 0;
  for (let parent = node.parent; parent; parent = parent.parent) {
    bound('Syntax depth', 'items', ++depth, 64);
    if (containers.includes(parent.type)) continue;
    const scope = scopes.find(item => item.node === parent.type);
    const name = scope && identifier(parent.childForFieldName(scope.field));
    if (!name) return null;
    names.unshift(name);
  }
  return names;
}

function declaration(label: Node, namespace: string, output: ExtractedFile, language: string, rules: Rules, at: (index: number) => number) {
  const node = label.parent!;
  const name = identifier(label);
  const scope = enclosing(node, rules);
  if (!scope || !name) return;
  const title = namespace + [...scope, name].join('.');
  bound('Declaration title', 'items', title.length, 1024);
  const params = node.childForFieldName(rules.parameters.field);
  const args = params?.namedChildren.flatMap(p => p && !rules.parameters.skip.includes(p.type) ? parameterGroup(p, rules) : []);
  const signature = args ? `${title}(${args.join(', ')})` : title;
  bound('Declaration signature', 'items', signature.length, 4096);
  const start = at(label.startIndex), end = at(label.endIndex);
  const { path, blob } = output.file;
  const ids = evidenceIds(path, `${node.type}:${signature}`, blob, start, end);
  output.records.push({
    ...ids, start, end, title, signature, declarationKind: node.type, ...lexical(tokens(signature)),
    kind: 'declaration', language,
  });
  bound('Declarations', 'items', output.records.length, 4096);
}

function capture(root: Node, query: Query, id: string, rules: Rules, text: string, result: ExtractedFile, signal: AbortSignal) {
  const at = byteOffsets(text);
  const matches = query.captures(root, { matchLimit: 4096 });
  if (query.didExceedMatchLimit()) bound('Syntax matches', 'items', 4097, 4096);
  let namespace: string | null = '';
  for (const { name, node } of matches) {
    signal.throwIfAborted();
    if (name === 'namespace') {
      const label = namespaceName(node, rules);
      namespace = label && Array.from(label).length <= 256 ? `${label}.` : null;
    } else if (name === 'label') {
      if (namespace !== null) declaration(node, namespace, result, id, rules, at);
    } else if (/^\.\.?\//u.test(node.text) && !/[#?%\\]/u.test(node.text) && node.text.length <= 1024) {
      result.links.push({ kind: 'import', url: node.text, start: at(node.startIndex), end: at(node.endIndex) });
      bound('References', 'items', result.links.length, 4096);
    }
  }
}

function syntax(grammar: Language, query: Query, id: string, rules: Rules): Extractor {
  return {
    async extract(file, text, signal) {
      signal.throwIfAborted();
      const parser = new TreeSitter.Parser();
      const result: ExtractedFile = { file, records: [], links: [] };
      try {
        parser.setLanguage(grammar);
        const tree = parser.parse(text);
        if (!tree) throw new Error('Parsing interrupted');
        try {
          if (tree.rootNode.hasError) return { ...result, parseFailed: true };
          capture(tree.rootNode, query, id, rules, text, result, signal);
          return result;
        } finally {
          tree.delete();
        }
      } finally {
        parser.delete();
      }
    },
  };
}

function compatibleRules(language: Language, rules: Rules) {
  const { scopes, types, receiver, parameters: p, containers } = rules;
  const nodes = [...containers, ...scopes.map(scope => scope.node), ...types, ...p.skip, ...p.direct, ...p.first,
    ...p.identifiers, receiver?.unwrap];
  const fields = [...scopes.map(scope => scope.field), p.field, ...p.names, p.type, receiver?.field, receiver?.type];
  return nodes.every(node => !node || language.idForNodeType(node, true)) &&
    fields.every(field => !field || language.fieldIdForName(field));
}

// WASM modules live for the lifetime of the local parser. Reacquire both checked files for every job.
const languages = new Map<string, Promise<Language>>();
let initialized: Promise<void> | undefined;

async function load(pack: Extract<LanguagePack, { adapter: 'tree-sitter' }>, grammar: Buffer, data: Buffer) {
  const key = pack.files[0].sha256;
  try {
    const rules = captureRules(new TextDecoder('utf-8', { fatal: true }).decode(data));
    await (initialized ??= TreeSitter.Parser.init());
    let pending = languages.get(key);
    if (!pending) {
      pending = TreeSitter.Language.load(grammar).catch((error: unknown) => { languages.delete(key); throw error; });
      languages.set(key, pending);
    }
    const language = await pending;
    if (language.abiVersion !== pack.abi || Boolean(rules.imports) !== pack.imports ||
      !compatibleRules(language, rules)) throw new Error('INVALID_PACK');
    const query = new TreeSitter.Query(language, rules.query);
    return { query, extractor: syntax(language, query, pack.id, rules) };
  } catch {
    throw new Error('INVALID_PACK');
  }
}

export async function extractors(packs: readonly LanguagePack[], store: InformationDeps['packs'], signal: AbortSignal,
  budget?: PassageBudget | null) {
  const selected = new Map<string, Extractor>();
  const files = new Map<string, Buffer>();
  const cleanup: (() => void)[] = [];
  function release() {
    for (const dispose of cleanup.reverse()) dispose();
    cleanup.length = 0;
  }
  async function read(file: PackFile) {
    const bytes = files.get(file.sha256);
    if (bytes) return bytes;
    if (!store) throw new Error('PACK_MISSING');
    const lease = await store.lease(file, signal);
    cleanup.push(lease.release);
    files.set(file.sha256, lease.bytes);
    return lease.bytes;
  }
  try {
    for (const pack of packs) {
      signal.throwIfAborted();
      if (pack.adapter === 'markdown') {
        selected.set(pack.id, { async extract(file, text, abort) {
          abort.throwIfAborted();
          return extractDocument(file, text, budget);
        } });
      } else {
        const { extractor, query } = await load(pack, await read(pack.files[0]), await read(pack.files[1]));
        cleanup.push(() => query.delete());
        selected.set(pack.id, extractor);
      }
    }
    signal.throwIfAborted();
    return {
      release,
      forPath(path: string) {
        const id = formatFor(path, packs);
        const extractor = id && selected.get(id);
        if (!extractor) throw new Error('Unsupported language');
        return extractor;
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}
