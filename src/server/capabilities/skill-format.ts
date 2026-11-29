import { createHash } from 'node:crypto';
import { countHiddenCharacters } from './hidden-characters.js';

export type SkillFileInput = { path: string; text: string } | { path: string; base64: string };

export interface StoredFile {
  path: string;
  encoding: 'text' | 'base64';
  bytes: Uint8Array;
}

export interface SkillFrontmatter {
  name: string;
  description: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
  allowedTools?: string;
}

export interface ParsedSkill {
  name: string;
  description: string;
  frontmatter: SkillFrontmatter;
  body: string;
  files: StoredFile[];
  contentHash: string;
  hiddenCharacters: number;
}

export class SkillInvalid extends Error {
  readonly fields: { field: string; code: string }[];

  constructor(fields: { field: string; code: string }[]) {
    super(`Skill is invalid: ${fields.map(({ field, code }) => `${field} ${code}`).join(', ')}.`);
    this.fields = fields;
  }
}

export const skillNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const skillLimits = { skillMdBytes: 262_144, files: 100, totalBytes: 5_242_880 } as const;

type Report = (field: string, code: string) => void;
interface Entry { key: string; value: string; lines: string[] }
type Value =
  | { kind: 'text'; text: string }
  | { kind: 'empty' }
  | { kind: 'map'; indent: number; lines: string[] }
  | { kind: 'unsupported' };

const unsupported: Value = { kind: 'unsupported' };
const recognizedKeys = new Set(['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools']);
const scalarOnlyKeys = new Set(['license', 'compatibility']);
const escapes: Record<string, string> = { n: '\n', t: '\t' };

const ignorable = (line: string) => /^[ \t]*(?:#.*)?$/s.test(line);
const spaces = (line: string) => line.length - line.replace(/^ +/, '').length;
const withoutBom = (text: string) => text.replace(/^\uFEFF/, '');
const textInvalid = (text: string) => !text.isWellFormed() || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text);
const byPath = (a: StoredFile, b: StoredFile) => Number(a.path > b.path) - Number(a.path < b.path);

function validPath(path: string): boolean {
  const segments = path.split('/');
  return path.length <= 512 && segments.length <= 16 && path.isWellFormed() && !/[\\:\u0000-\u001F\u007F]/.test(path) &&
    segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

// Lines sit at the even indices and their line breaks at the odd ones; `close` is the closing delimiter's index, or -1.
function splitSkillMd(source: string) {
  const parts = source.split(/(\r?\n)/);
  const close = parts[0] === '---'
    ? parts.findIndex((part, index) => index > 0 && index % 2 === 0 && (part === '---' || part === '...'))
    : -1;
  return { parts, close };
}

// Groups `key: value` lines at `indent` with the blank, comment, deeper or `- item` lines that follow them.
function group(lines: readonly string[], indent: number): { entries: Entry[]; stray: boolean } {
  const entries: Entry[] = [];
  let stray = false;
  for (const line of lines) {
    const width = spaces(line);
    const rest = line.slice(indent);
    const last = entries.at(-1);
    if (width === indent && /^[A-Za-z][A-Za-z0-9_-]*:(?:[ \t]|$)/.test(rest)) {
      const colon = rest.indexOf(':');
      entries.push({ key: rest.slice(0, colon), value: rest.slice(colon + 1).replace(/^[ \t]+/, ''), lines: [] });
    } else if (last && (ignorable(line) || width > indent || (width === indent && /^-(?:[ \t]|$)/.test(rest)))) last.lines.push(line);
    else if (!ignorable(line)) stray = true;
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
    const text = /^"((?:[^"\\]|\\(?:["\\nt]|u[0-9A-Fa-f]{4}))*)"(?:[ \t]+#.*|[ \t]*)$/s.exec(value)?.[1]
      ?.replace(/\\(u[0-9A-Fa-f]{4}|.)/gs, (_, escape: string) =>
        escape.length > 1 ? String.fromCharCode(Number.parseInt(escape.slice(1), 16)) : escapes[escape] ?? escape);
    return text === undefined || textInvalid(text) ? unsupported : { kind: 'text', text };
  }
  if (/^(?:[[\]{},&*!|>%@`]|[-?:](?:[ \t]|$))/.test(value)) return unsupported;
  // The lookbehind keeps the trim linear on long runs of spaces.
  const text = value.replace(/[ \t]#.*$/s, '').replace(/(?<![ \t])[ \t]+$/, '');
  return /:(?:[ \t]|$)/.test(text) ? unsupported : { kind: 'text', text };
}

// Follows YAML: the first non-empty line sets the indentation, and `>` keeps the breaks around more-indented lines.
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

function readMetadata({ indent, lines }: { indent: number; lines: readonly string[] }): Record<string, string> | 'unsupported' | 'invalid' {
  const { entries, stray } = group(lines, indent);
  const metadata = new Map<string, string>();
  let unsupportedForm = stray;
  let invalid = false;
  for (const entry of entries) {
    const value = readValue(entry, indent);
    if (value.kind === 'unsupported') unsupportedForm = true;
    else if (value.kind !== 'text' || metadata.has(entry.key)) invalid = true;
    else metadata.set(entry.key, value.text);
  }
  return unsupportedForm ? 'unsupported' : invalid ? 'invalid' : Object.fromEntries(metadata);
}

// Recognized keys are parsed; any other key is skipped unread. A recognized key written outside the subset
// gives FRONTMATTER_UNSUPPORTED alone, without that key's own checks.
function readFrontmatter(lines: readonly string[], report: Report): SkillFrontmatter | undefined {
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
  if (top.stray || metadata === 'unsupported' || [...values.values()].some((value) => value.kind === 'unsupported')) {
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
  check('name', name !== undefined && name.length <= 64 && skillNamePattern.test(name), 'NAME_INVALID');
  check('description', description !== undefined && description.length >= 1 && description.length <= 1_024, 'DESCRIPTION_INVALID');
  check('compatibility', compatibility === undefined || compatibility.length <= 500, 'COMPATIBILITY_TOO_LONG');
  check('metadata', metadataKind !== 'text' && metadataKind !== 'empty' && metadata !== 'invalid', 'METADATA_INVALID');
  check('allowed-tools', toolsKind !== 'empty' && toolsKind !== 'map', 'ALLOWED_TOOLS_INVALID');
  if (name === undefined || description === undefined) return undefined;
  const license = text('license');
  const allowedTools = text('allowed-tools');
  return {
    name,
    description,
    ...(license !== undefined && { license }),
    ...(compatibility !== undefined && { compatibility }),
    ...(typeof metadata === 'object' && { metadata }),
    ...(allowedTools !== undefined && { allowedTools }),
  };
}

export function skillContentHash(files: readonly StoredFile[]): string {
  const hash = createHash('sha256');
  for (const file of [...files].sort(byPath)) hash.update(`${file.path}\n${file.encoding}\n${file.bytes.length}\n`).update(file.bytes);
  return hash.digest('hex');
}

export function parseSkill(files: readonly SkillFileInput[]): ParsedSkill {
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
  if (files.length > skillLimits.files) report('files', 'TOO_MANY_FILES');
  if (stored.reduce((total, file) => total + file.bytes.length, 0) > skillLimits.totalBytes) report('files', 'TOTAL_TOO_LARGE');

  const skillMd = files.find((file) => file.path === 'SKILL.md');
  let frontmatter: SkillFrontmatter | undefined;
  let body = '';
  if (!skillMd) report('SKILL.md', 'MISSING_SKILL_MD');
  else if ('text' in skillMd) {
    const { parts, close } = splitSkillMd(withoutBom(skillMd.text));
    if (close < 0) report('SKILL.md', 'FRONTMATTER_MISSING');
    else {
      frontmatter = readFrontmatter(parts.slice(1, close).filter((_, index) => index % 2 === 1), report);
      body = parts.slice(close + 2).join('');
    }
  }
  if (fields.length > 0 || !frontmatter) throw new SkillInvalid(fields);
  const sorted = stored.sort(byPath);
  return {
    name: frontmatter.name,
    description: frontmatter.description,
    frontmatter,
    body,
    files: sorted,
    contentHash: skillContentHash(sorted),
    hiddenCharacters,
  };
}

export function renameSkill(skillMd: string, name: string): string {
  const bom = skillMd.startsWith('\uFEFF') ? '\uFEFF' : '';
  const { parts, close } = splitSkillMd(skillMd.slice(bom.length));
  const line = parts.findIndex((part, index) => index % 2 === 0 && index < close && /^name:(?:[ \t]|$)/.test(part));
  if (line < 0) return skillMd;
  parts[line] = `name: ${name}`;
  return bom + parts.join('');
}
