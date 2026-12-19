import { isAlias, isMap, isNode, isPair, isScalar, isSeq, LineCounter, parseDocument, visit } from 'yaml';
import { countHidden, textInvalid } from '../agents/format.js';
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

/** Parse a delimited SKILL.md without normalizing the bytes used for history, copies or delivery. */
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
    schema: 'failsafe', version: '1.2', strict: true, uniqueKeys: true,
    merge: false, resolveKnownTags: false, customTags: [], prettyErrors: false, lineCounter, keepSourceTokens: true,
  });
  const line = (offset: number) => lineCounter.linePos(offset).line + 1;
  const unsupported = (offset = 0) => invalid('FRONTMATTER_UNSUPPORTED', line(offset));
  const root = doc.contents;
  if (!isMap(root) || doc.directives.docStart || doc.directives.yaml.explicit) return unsupported();
  const entry = (key: string) => root.items.find((pair) => isScalar(pair.key) && pair.key.value === key);
  const nameEntry = entry('name');
  if (nameEntry && isScalar(nameEntry.value) && nameEntry.value.range && isNode(nameEntry.key) && nameEntry.key.range) {
    const [valueStart, valueEnd] = nameEntry.value.range;
    const keyStart = nameEntry.key.range[0];
    const tokenOnly = !!root.flow || !!nameEntry.srcToken?.start.some((token) => token.type === 'explicit-key-ind');
    // A block entry owns its inline comment and continuations, not subsequent blank or comment lines.
    const end = header.slice(0, valueEnd).trimEnd().length;
    const lineEnd = header.indexOf('\n', end);
    nameSpan = {
      start: start + (tokenOnly ? valueStart : keyStart),
      end: start + (tokenOnly ? end : lineEnd - Number(header[lineEnd - 1] === '\r')),
      tokenOnly,
    };
  }
  const metadata = entry('metadata')?.value;
  const error = doc.errors[0] ?? doc.warnings[0];
  if (error) {
    const offset = error.pos[0];
    if (error.code === 'DUPLICATE_KEY' && isMap(metadata) && metadata.range &&
        offset >= metadata.range[0] && offset < metadata.range[1]) {
      return invalid('METADATA_INVALID', line(offset), 'metadata');
    }
    return unsupported(offset);
  }

  let forbidden: number | undefined;
  visit(doc, (key, node) => {
    if (isPair(node) && !isScalar(node.key)) {
      forbidden = isNode(node.key) ? node.key.range?.[0] ?? 0 : 0;
    } else if (isNode(node) && (
      isAlias(node) || node.anchor || node.tag ||
      (isScalar(node) && (typeof node.value !== 'string' || textInvalid(node.value) || (key === 'key' && node.value === '<<')))
    )) {
      forbidden = node.range?.[0] ?? 0;
    }
    return forbidden === undefined ? undefined : visit.BREAK;
  });
  if (forbidden !== undefined) return unsupported(forbidden);

  let escapedHidden = 0;
  const scalar = (node: unknown, part: 'key' | 'value' = 'value') => {
    if (!isScalar(node) || typeof node.value !== 'string') return undefined;
    if (part === 'value' && node.type === 'PLAIN' && !node.value) return undefined;
    if (node.type === 'QUOTE_DOUBLE' && node.range) {
      escapedHidden += countHidden(node.value) - countHidden(header.slice(node.range[0], node.range[1]));
    }
    return node.value;
  };
  const values = new Map<string, string>();
  for (const key of SKILL_FRONTMATTER_KEYS) {
    const node = entry(key)?.value;
    if (isSeq(node) || (isMap(node) && (key === 'license' || key === 'compatibility'))) {
      return unsupported(node.range?.[0]);
    }
    const value = scalar(node);
    if (value !== undefined) values.set(key, value);
  }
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
  if (!isValidSkillName(name)) report('name', 'NAME_INVALID');
  if (!description.trim() || description.length > MAX_SKILL_DESCRIPTION_LENGTH) report('description', 'DESCRIPTION_INVALID');
  if (lengths.compatibility > MAX_SKILL_COMPATIBILITY_LENGTH) report('compatibility', 'COMPATIBILITY_TOO_LONG');
  const fields = new Map<string, string>();
  if (isMap(metadata)) {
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
  } else if (entry('metadata')) report('metadata', 'METADATA_INVALID');
  if (entry('allowed-tools') && allowedTools === undefined) report('allowed-tools', 'ALLOWED_TOOLS_INVALID');
  if (problems.length || !nameSpan) return invalid();
  return {
    ok: true, body: text.slice(bodyStart), bodyStart, nameSpan, lengths, problems, escapedHidden,
    frontmatter: {
      name, description,
      ...(license !== undefined && { license }),
      ...(compatibility !== undefined && { compatibility }),
      ...(metadata && { metadata: Object.fromEntries(fields) }),
      ...(allowedTools !== undefined && { allowedTools }),
    },
  };
}

export class InvalidSkillHeader extends Error {
  constructor() {
    super('INVALID_SKILL');
  }
}

/** BYOC Markdown substitutions must never rewrite skill metadata. */
export function adaptSkillBody(text: string, adapt: (body: string) => string): string {
  const source = readSkillFrontmatter(text);
  if (!source.ok) throw new InvalidSkillHeader();
  const delivered = text.slice(0, source.bodyStart) + adapt(source.body);
  if (!readSkillFrontmatter(delivered).ok) throw new InvalidSkillHeader();
  return delivered;
}
