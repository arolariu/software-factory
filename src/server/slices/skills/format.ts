import { createHash } from 'node:crypto';
import {
  MAX_SKILL_COMPATIBILITY_LENGTH,
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_FILES,
  MAX_SKILL_MD_BYTES,
  MAX_SKILL_NAME_LENGTH,
  MAX_SKILL_PATH_LENGTH,
  MAX_SKILL_PATH_SEGMENTS,
  MAX_SKILL_TOTAL_BYTES,
} from '../../../shared/slices/skills/constants.js';
import { skillNameRegex } from '../../../shared/slices/skills/skill-name.js';
import { countHiddenCharacters } from '../../core/security/hidden-characters.js';
import {
  RECOGNIZED_SKILL_FRONTMATTER_KEYS,
  SCALAR_ONLY_SKILL_KEYS,
} from './constants.js';

/** Raw text or base64 file input accepted by {@link parseSkill}. */
export type SkillFileInput = { path: string; text: string } | { path: string; base64: string };

/** Validated file entry ready for persistence in `skill_files`. */
export interface StoredFile {
  path: string;
  encoding: 'text' | 'base64';
  bytes: Uint8Array;
}

/** Parsed YAML frontmatter metadata from `SKILL.md`. */
export interface SkillFrontmatter {
  name: string;
  description: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
  allowedTools?: string;
}

/** Validated skill bundle returned by {@link parseSkill}. */
export interface ParsedSkill {
  name: string;
  description: string;
  frontmatter: SkillFrontmatter;
  body: string;
  files: StoredFile[];
  contentHash: string;
  hiddenCharacters: number;
}

/** Validation error thrown by {@link parseSkill} carrying structured field error codes. */
export class SkillInvalid extends Error {
  readonly fields: { field: string; code: string }[];

  constructor(fields: { field: string; code: string }[]) {
    super(`Skill is invalid: ${fields.map(({ field, code }) => `${field} ${code}`).join(', ')}.`);
    this.fields = fields;
  }
}

/** Compiled regex matching valid skill slugs. */
export const skillNamePattern = skillNameRegex;

/** Byte and file-count ceilings enforced by {@link parseSkill}. */
export const skillLimits = {
  skillMdBytes: MAX_SKILL_MD_BYTES,
  files: MAX_SKILL_FILES,
  totalBytes: MAX_SKILL_TOTAL_BYTES,
} as const;

type Report = (field: string, code: string) => void;
interface Entry {
  key: string;
  value: string;
  lines: string[];
  index: number;
}
interface TextValue {
  kind: 'text';
  text: string;
  escapedHidden?: number;
}
interface ParsedFrontmatter {
  frontmatter: SkillFrontmatter;
  escapedHidden: number;
}
type Value =
  | TextValue
  | { kind: 'empty' }
  | { kind: 'map'; indent: number; lines: string[] }
  | { kind: 'unsupported' };

const unsupported: Value = { kind: 'unsupported' };
const recognizedKeys = new Set<string>(RECOGNIZED_SKILL_FRONTMATTER_KEYS);
const scalarOnlyKeys = new Set<string>(SCALAR_ONLY_SKILL_KEYS);
const escapes: Record<string, string> = { n: '\n', t: '\t' };

const ignorable = (line: string) => /^[ \t]*(?:#.*)?$/s.test(line);
const spaces = (line: string) => line.length - line.replace(/^ +/, '').length;
const withoutBom = (text: string) => text.replace(/^\uFEFF/, '');
const textInvalid = (text: string) => !text.isWellFormed() || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text);
const byPath = (a: StoredFile, b: StoredFile) => Number(a.path > b.path) - Number(a.path < b.path);

function validPath(path: string): boolean {
  const segments = path.split('/');
  return (
    path.length <= MAX_SKILL_PATH_LENGTH &&
    segments.length <= MAX_SKILL_PATH_SEGMENTS &&
    path.isWellFormed() &&
    !/[\\:\u0000-\u001F\u007F]/.test(path) &&
    segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  );
}

function splitSkillMd(source: string) {
  const parts = source.split(/(\r?\n)/);
  const close =
    parts[0] === '---'
      ? parts.findIndex((part, index) => index > 0 && index % 2 === 0 && (part === '---' || part === '...'))
      : -1;
  const lines = close < 0 ? [] : parts.slice(1, close).filter((_, index) => index % 2 === 1);
  return { parts, close, lines };
}

function group(lines: readonly string[], indent: number): { entries: Entry[]; stray: boolean } {
  const entries: Entry[] = [];
  let stray = false;
  for (const [index, line] of lines.entries()) {
    const width = spaces(line);
    const rest = line.slice(indent);
    const last = entries.at(-1);
    if (width === indent && /^[A-Za-z][A-Za-z0-9_-]*:(?:[ \t]|$)/.test(rest)) {
      const colon = rest.indexOf(':');
      entries.push({ key: rest.slice(0, colon), value: rest.slice(colon + 1).replace(/^[ \t]+/, ''), lines: [], index });
    } else if (last && (ignorable(line) || width > indent || (width === indent && /^-(?:[ \t]|$)/.test(rest)))) {
      last.lines.push(line);
    } else if (!ignorable(line)) {
      stray = true;
    }
  }
  return { entries, stray };
}

function readValue({ value, lines }: Entry, indent: number): Value {
  const content = lines.filter((line) => !ignorable(line));
  if (value === '' || value.startsWith('#')) {
    const [first] = content;
    if (first === undefined) return { kind: 'empty' };
    return /^ +[A-Za-z][A-Za-z0-9_-]*:(?:[ \t]|$)/.test(first) ? { kind: 'map', indent: spaces(first), lines } : unsupported;
  }
  const header = /^([|>])([+-]?)(?:[ \t]+#.*|[ \t]*)$/s.exec(value);
  if (header) return blockScalar(header[1] === '>', header[2], lines, indent);
  if (content.length > 0) return unsupported;
  if (value.startsWith("'")) {
    const quoted = /^'((?:[^']|'')*)'(?:[ \t]+#.*|[ \t]*)$/s.exec(value)?.[1];
    return quoted === undefined ? unsupported : { kind: 'text', text: quoted.replaceAll("''", "'") };
  }
  if (value.startsWith('"')) {
    const quoted = /^"((?:[^"\\]|\\(?:["\\nt]|u[0-9A-Fa-f]{4}))*)"(?:[ \t]+#.*|[ \t]*)$/s.exec(value)?.[1];
    if (quoted === undefined) return unsupported;
    const text = quoted.replace(/\\(u[0-9A-Fa-f]{4}|.)/gs, (_, escape: string) =>
      escape.length > 1 ? String.fromCharCode(Number.parseInt(escape.slice(1), 16)) : escapes[escape] ?? escape,
    );
    const escapedHidden = countHiddenCharacters(text) - countHiddenCharacters(quoted);
    return textInvalid(text) ? unsupported : { kind: 'text', text, escapedHidden };
  }
  if (/^(?:[[\]{},&*!|>%@`]|[-?:](?:[ \t]|$))/.test(value)) return unsupported;
  const text = value.replace(/[ \t]#.*$/s, '').replace(/(?<![ \t])[ \t]+$/, '');
  return /:(?:[ \t]|$)/.test(text) ? unsupported : { kind: 'text', text };
}

function blockScalar(folded: boolean, chomping: string | undefined, lines: readonly string[], parent: number): Value {
  const first = lines.find((line) => /[^ ]/.test(line));
  const width = first === undefined ? 0 : spaces(first);
  const indent = width > parent ? width : Infinity;
  let text = '';
  let breaks = 0;
  let started = false;
  let moreIndented = false;
  let end = lines.length;
  for (const [index, line] of lines.entries()) {
    const lineWidth = spaces(line);
    if (lineWidth === line.length && (!started || lineWidth <= indent)) {
      if (lineWidth > indent) return unsupported;
      breaks += 1;
    } else if (lineWidth < indent) {
      end = index;
      break;
    } else {
      const content = line.slice(indent);
      const spaced = /^[ \t]/.test(content);
      if (!folded || spaced || moreIndented) text += '\n'.repeat(started ? breaks + 1 : breaks);
      else text += breaks > 0 ? '\n'.repeat(breaks) : started ? ' ' : '';
      text += content;
      started = true;
      moreIndented = spaced;
      breaks = 0;
    }
  }
  if (!lines.slice(end).every(ignorable)) return unsupported;
  if (chomping === '+') text += '\n'.repeat(started ? breaks + 1 : breaks);
  else if (chomping !== '-' && started) text += '\n';
  return { kind: 'text', text };
}

function readMetadata({
  indent,
  lines,
}: {
  indent: number;
  lines: readonly string[];
}): Map<string, TextValue> | 'unsupported' | 'invalid' {
  const { entries, stray } = group(lines, indent);
  const metadata = new Map<string, TextValue>();
  let unsupportedForm = stray;
  let invalid = false;
  for (const entry of entries) {
    const value = readValue(entry, indent);
    if (value.kind === 'unsupported') unsupportedForm = true;
    else if (value.kind !== 'text' || metadata.has(entry.key)) invalid = true;
    else metadata.set(entry.key, value);
  }
  return unsupportedForm ? 'unsupported' : invalid ? 'invalid' : metadata;
}

function readFrontmatter(lines: readonly string[], report: Report): ParsedFrontmatter | undefined {
  const top = group(lines, 0);
  const values = new Map<string, Value>();
  for (const entry of top.entries) {
    if (!recognizedKeys.has(entry.key)) continue;
    const value = values.has(entry.key) ? unsupported : readValue(entry, 0);
    values.set(entry.key, value.kind === 'map' && scalarOnlyKeys.has(entry.key) ? unsupported : value);
  }
  const kind = (key: string) => values.get(key)?.kind;
  const text = (key: string) => {
    const value = values.get(key);
    return value?.kind === 'text' ? value.text : undefined;
  };
  const metadataValue = values.get('metadata');
  const metadata = metadataValue?.kind === 'map' ? readMetadata(metadataValue) : undefined;
  if (
    top.stray ||
    metadata === 'unsupported' ||
    [...values.values()].some((value) => value.kind === 'unsupported')
  ) {
    report('SKILL.md', 'FRONTMATTER_UNSUPPORTED');
  }
  const check = (key: string, valid: boolean, code: string) => {
    if (!valid && kind(key) !== 'unsupported') report(key, code);
  };
  const name = text('name');
  const description = text('description');
  const compatibility = text('compatibility');
  const metadataKind = kind('metadata');
  const toolsKind = kind('allowed-tools');
  check('name', name !== undefined && name.length <= MAX_SKILL_NAME_LENGTH && skillNamePattern.test(name), 'NAME_INVALID');
  check(
    'description',
    description !== undefined && description.length >= 1 && description.length <= MAX_SKILL_DESCRIPTION_LENGTH,
    'DESCRIPTION_INVALID',
  );
  check('compatibility', compatibility === undefined || compatibility.length <= MAX_SKILL_COMPATIBILITY_LENGTH, 'COMPATIBILITY_TOO_LONG');
  check('metadata', metadataKind !== 'text' && metadataKind !== 'empty' && metadata !== 'invalid', 'METADATA_INVALID');
  check('allowed-tools', toolsKind !== 'empty' && toolsKind !== 'map', 'ALLOWED_TOOLS_INVALID');
  if (name === undefined || description === undefined) return undefined;
  const license = text('license');
  const allowedTools = text('allowed-tools');
  const decoded = [...values.values(), ...(typeof metadata === 'object' ? metadata.values() : [])];
  return {
    frontmatter: {
      name,
      description,
      ...(license !== undefined && { license }),
      ...(compatibility !== undefined && { compatibility }),
      ...(typeof metadata === 'object' && {
        metadata: Object.fromEntries([...metadata].map(([key, value]) => [key, value.text])),
      }),
      ...(allowedTools !== undefined && { allowedTools }),
    },
    escapedHidden: decoded.reduce((total, value) => total + (value.kind === 'text' ? value.escapedHidden ?? 0 : 0), 0),
  };
}

/** Computes a deterministic SHA-256 content hash over path-sorted skill files. */
export function skillContentHash(files: readonly StoredFile[]): string {
  const hash = createHash('sha256');
  for (const file of [...files].sort(byPath)) {
    hash.update(`${file.path}\n${file.encoding}\n${file.bytes.length}\n`).update(file.bytes);
  }
  return hash.digest('hex');
}

/** Parses and validates a skill file bundle (`SKILL.md` + companion files), throwing {@link SkillInvalid} on errors. */
export function parseSkill(files: readonly SkillFileInput[]): ParsedSkill {
  if (files.length > skillLimits.files) throw new SkillInvalid([{ field: 'files', code: 'TOO_MANY_FILES' }]);
  const fields: { field: string; code: string }[] = [];
  const report: Report = (field, code) => {
    fields.push({ field, code });
  };
  const seen = new Set<string>();
  let hiddenCharacters = 0;
  const stored = files.map((file, index): StoredFile => {
    const field = `files[${index}]`;
    const folded = file.path.toLowerCase();
    if (!validPath(file.path)) report(field, 'PATH_INVALID');
    else if (seen.has(folded)) report(field, 'PATH_DUPLICATE');
    seen.add(folded);
    const isSkillMd = file.path === 'SKILL.md';
    if (!('text' in file)) {
      const bytes = Buffer.from(file.base64, 'base64');
      if (bytes.toString('base64') !== file.base64) report(field, 'BASE64_INVALID');
      if (isSkillMd) report(field, 'ENCODING_INVALID');
      return { path: file.path, encoding: 'base64', bytes };
    }
    const bytes = Buffer.from(file.text);
    if (textInvalid(file.text)) report(field, 'TEXT_INVALID');
    if (isSkillMd && bytes.length > skillLimits.skillMdBytes) report(field, 'FILE_TOO_LARGE');
    hiddenCharacters += countHiddenCharacters(isSkillMd ? withoutBom(file.text) : file.text);
    return { path: file.path, encoding: 'text', bytes };
  });
  if (stored.reduce((total, file) => total + file.bytes.length, 0) > skillLimits.totalBytes) {
    report('files', 'TOTAL_TOO_LARGE');
  }

  const skillMd = files.find((file) => file.path === 'SKILL.md');
  let parsed: ParsedFrontmatter | undefined;
  let body = '';
  if (!skillMd) report('SKILL.md', 'MISSING_SKILL_MD');
  else if ('text' in skillMd) {
    const { parts, close, lines } = splitSkillMd(withoutBom(skillMd.text));
    if (close < 0) report('SKILL.md', 'FRONTMATTER_MISSING');
    else {
      parsed = readFrontmatter(lines, report);
      body = parts.slice(close + 2).join('');
    }
  }
  if (fields.length > 0 || !parsed) throw new SkillInvalid(fields);
  const { frontmatter, escapedHidden } = parsed;
  const sorted = stored.sort(byPath);
  return {
    name: frontmatter.name,
    description: frontmatter.description,
    frontmatter,
    body,
    files: sorted,
    contentHash: skillContentHash(sorted),
    hiddenCharacters: hiddenCharacters + escapedHidden,
  };
}

/** Replaces the `name` entry inside `SKILL.md` frontmatter while preserving all remaining formatting and line breaks. */
export function renameSkill(skillMd: string, name: string): string {
  const bom = skillMd.startsWith('\uFEFF') ? '\uFEFF' : '';
  const { parts, lines } = splitSkillMd(skillMd.slice(bom.length));
  const entry = group(lines, 0).entries.find((candidate) => candidate.key === 'name');
  if (!entry) return skillMd;
  const valueLines = entry.lines.findLastIndex((line) => !ignorable(line)) + 1;
  parts.splice(2 * entry.index + 2, 2 * valueLines + 1, `name: ${name}`);
  return bom + parts.join('');
}
