import { CST, isAlias, isMap, isNode, isScalar, isSeq, Lexer, LineCounter, parseDocument, visit, type YAMLMap } from 'yaml';
import { countHiddenCharacters, textInvalid } from '../../core/hidden-characters.js';
import {
  MAX_SKILL_COMPATIBILITY_LENGTH,
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_MD_BYTES,
  SKILL_FRONTMATTER_KEYS,
} from './constants.js';
import type { SkillFrontmatter } from './schemas.js';
import { isValidSkillName } from './skill-name.js';

type NameSpan = { start: number; end: number; tokenOnly: boolean };
type Problem = { field: string; code: string; line: number };

export type SkillHeaderResult = {
  body: string;
  lengths: { name: number; description: number; compatibility: number };
  problems: Problem[];
} & (
  | { ok: false; bodyStart: number | null; nameSpan: NameSpan | null }
  | { ok: true; bodyStart: number; nameSpan: NameSpan; frontmatter: SkillFrontmatter; escapedHidden: number }
);

const encoder = new TextEncoder();

function pairFor(map: YAMLMap, key: string) {
  return map.items.find((pair) => isScalar(pair.key) && pair.key.value === key);
}

function nameRange(root: YAMLMap, header: string, start: number): NameSpan | null {
  const pair = pairFor(root, 'name');
  if (!pair || !isScalar(pair.value) || !pair.value.range || !isNode(pair.key) || !pair.key.range) return null;
  const [valueStart, valueEnd] = pair.value.range;
  const tokenOnly = !!root.flow || !!pair.srcToken?.start.some((token) => token.type === 'explicit-key-ind');
  // A block entry owns its inline comment and continuations, not subsequent blank or comment lines.
  const end = header.slice(0, valueEnd).trimEnd().length;
  const lineEnd = header.indexOf('\n', end);
  return {
    start: start + (tokenOnly ? valueStart : pair.key.range[0]),
    end: start + (tokenOnly ? end : lineEnd - Number(header[lineEnd - 1] === '\r')),
    tokenOnly,
  };
}

// yaml's uniqueKeys scans every preceding pair. Check decoded keys once per mapping instead.
function invalidKey(map: YAMLMap) {
  const keys = new Set<string>();
  for (const { key } of map.items) {
    if (!isScalar(key) || typeof key.value !== 'string' || key.value === '<<') {
      return { offset: isNode(key) ? key.range?.[0] ?? 0 : 0, duplicate: false };
    }
    if (keys.has(key.value)) return { offset: key.range?.[0] ?? 0, duplicate: true };
    keys.add(key.value);
  }
  return undefined;
}

// yaml drops the empty verbatim tag from the AST. A quoted or block scalar may contain the same text.
function emptyTagOffset(header: string) {
  if (!header.includes('!<>')) return undefined;
  let offset = 0;
  let scalar = false;
  for (const token of new Lexer().lex(header)) {
    if (!scalar && token === '!<>') return offset;
    scalar = token === CST.SCALAR;
    if (!scalar && token !== CST.DOCUMENT && token !== CST.FLOW_END) offset += token.length;
  }
  return undefined;
}

function checkNodes(root: YAMLMap, metadata: unknown, header: string) {
  const offset = emptyTagOffset(header);
  if (offset !== undefined) return { offset, metadata: false };
  let problem: { offset: number; metadata: boolean } | undefined;
  visit(root, (_, node) => {
    if (!isNode(node)) return;
    if (isAlias(node) || node.anchor || node.tag ||
        (isScalar(node) && (typeof node.value !== 'string' || textInvalid(node.value)))) {
      problem = { offset: node.range?.[0] ?? 0, metadata: false };
    } else if (isMap(node)) {
      const key = invalidKey(node);
      if (key) problem = { offset: key.offset, metadata: key.duplicate && node === metadata };
    }
    return problem ? visit.BREAK : undefined;
  });
  return problem;
}

/** Parse a delimited SKILL.md without normalizing the bytes used for history or copies. */
export function readSkillFrontmatter(text: string): SkillHeaderResult {
  const lengths = { name: 0, description: 0, compatibility: 0 };
  const problems: Problem[] = [];
  let bodyStart: number | null = null;
  let nameSpan: NameSpan | null = null;
  const invalid = (code?: string, line = 1, field = 'SKILL.md'): SkillHeaderResult => {
    if (code) problems.push({ field, code, line });
    return { ok: false, body: bodyStart === null ? '' : text.slice(bodyStart), bodyStart, nameSpan, lengths, problems };
  };
  if (text.length > MAX_SKILL_MD_BYTES || encoder.encode(text).length > MAX_SKILL_MD_BYTES) return invalid('FILE_TOO_LARGE');
  if (textInvalid(text)) return invalid('TEXT_INVALID');
  const start = /^\uFEFF?---\r?\n/.exec(text)?.[0].length;
  const close = /(?<=\n)(?:---|\.\.\.)(?:\r?\n|$)/.exec(text);
  if (!start || !close) return invalid('FRONTMATTER_MISSING');
  bodyStart = close.index + close[0].length;
  const header = text.slice(start, close.index);
  const lineCounter = new LineCounter();
  const doc = parseDocument(header, {
    schema: 'failsafe', version: '1.2', strict: true, uniqueKeys: false,
    merge: false, resolveKnownTags: false, customTags: [], prettyErrors: false, lineCounter, keepSourceTokens: true,
  });
  const line = (offset: number) => lineCounter.linePos(offset).line + 1;
  const unsupported = (offset = 0) => invalid('FRONTMATTER_UNSUPPORTED', line(offset));
  const root = doc.contents;
  if (!isMap(root) || doc.directives.docStart || doc.directives.yaml.explicit) return unsupported();
  if (doc.directives.docEnd) return unsupported(doc.range?.[1]);
  nameSpan = nameRange(root, header, start);
  const error = doc.errors[0] ?? doc.warnings[0];
  if (error) return unsupported(error.pos[0]);
  const problem = checkNodes(root, pairFor(root, 'metadata')?.value, header);
  if (problem?.metadata) return invalid('METADATA_INVALID', line(problem.offset), 'metadata');
  if (problem) return unsupported(problem.offset);
  return projectHeader(root, header, line, { bodyStart, nameSpan, body: text.slice(bodyStart), lengths, problems });
}

function projectHeader(root: YAMLMap, header: string, line: (offset: number) => number,
  data: { bodyStart: number; nameSpan: NameSpan | null; body: string; lengths: SkillHeaderResult['lengths']; problems: Problem[] },
): SkillHeaderResult {
  const { problems, lengths, nameSpan } = data;
  const entry = (key: string) => pairFor(root, key);
  const metadata = entry('metadata')?.value;
  const unsupported = (offset = 0): SkillHeaderResult => {
    problems.push({ field: 'SKILL.md', code: 'FRONTMATTER_UNSUPPORTED', line: line(offset) });
    return { ok: false, ...data };
  };

  let escapedHidden = 0;
  const scalar = (node: unknown, part: 'key' | 'value' = 'value') => {
    if (!isScalar(node) || typeof node.value !== 'string') return undefined;
    if (part === 'value' && node.type === 'PLAIN' && !node.value) return undefined;
    if (node.type === 'QUOTE_DOUBLE' && node.range) {
      escapedHidden += countHiddenCharacters(node.value) - countHiddenCharacters(header.slice(node.range[0], node.range[1]));
    }
    return node.value;
  };
  const values = new Map<string, string>();
  const readFields = () => {
    for (const key of SKILL_FRONTMATTER_KEYS) {
      const node = entry(key)?.value;
      if (isSeq(node) || (isMap(node) && (key === 'license' || key === 'compatibility'))) {
        return unsupported(node.range?.[0]);
      }
      const value = scalar(node);
      if (value !== undefined) values.set(key, value);
    }
    return undefined;
  };
  const invalidField = readFields();
  if (invalidField) return invalidField;
  const report = (field: string, code: string) => {
    const key = entry(field)?.key;
    problems.push({ field, code, line: isNode(key) && key.range ? line(key.range[0]) : 2 });
  };
  const name = values.get('name') ?? '';
  const description = values.get('description') ?? '';
  const license = values.get('license');
  const compatibility = values.get('compatibility');
  const allowedTools = values.get('allowed-tools');
  lengths.name = name.length;
  lengths.description = description.length;
  lengths.compatibility = compatibility?.length ?? 0;
  const validateFields = () => {
    if (!isValidSkillName(name)) report('name', 'NAME_INVALID');
    if (!description.trim() || description.length > MAX_SKILL_DESCRIPTION_LENGTH) report('description', 'DESCRIPTION_INVALID');
    if (lengths.compatibility > MAX_SKILL_COMPATIBILITY_LENGTH) report('compatibility', 'COMPATIBILITY_TOO_LONG');
    if (entry('allowed-tools') && allowedTools === undefined) report('allowed-tools', 'ALLOWED_TOOLS_INVALID');
  };
  validateFields();
  const fields = new Map<string, string>();
  const readMetadata = () => {
    if (!isMap(metadata)) {
      if (entry('metadata')) report('metadata', 'METADATA_INVALID');
      return undefined;
    }
    for (const { key, value } of metadata.items) {
      if (isSeq(value)) return unsupported(value.range?.[0]);
      const field = scalar(key, 'key');
      const item = scalar(value);
      if (field === undefined || item === undefined) {
        report('metadata', 'METADATA_INVALID');
        break;
      }
      fields.set(field, item);
    }
    return undefined;
  };
  const invalidMetadata = readMetadata();
  if (invalidMetadata) return invalidMetadata;
  if (problems.length || !nameSpan) return { ok: false, ...data };
  return {
    ok: true, ...data, nameSpan, escapedHidden,
    frontmatter: {
      name, description,
      ...(license !== undefined && { license }),
      ...(compatibility !== undefined && { compatibility }),
      ...(isMap(metadata) && { metadata: Object.fromEntries(fields) }),
      ...(allowedTools !== undefined && { allowedTools }),
    },
  };
}
