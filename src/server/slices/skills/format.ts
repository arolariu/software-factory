import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { countHidden, textInvalid } from '../../../shared/slices/agents/format.js';
import {
  MAX_SKILL_FILES,
  MAX_SKILL_MD_BYTES,
  MAX_SKILL_PATH_LENGTH,
  MAX_SKILL_PATH_SEGMENTS,
  MAX_SKILL_TOTAL_BYTES,
} from '../../../shared/slices/skills/constants.js';
import { readSkillFrontmatter, type SkillHeaderResult } from '../../../shared/slices/skills/frontmatter.js';
import type { SkillFile, SkillFrontmatter } from '../../../shared/slices/skills/schemas.js';
import { skillNameRegex } from '../../../shared/slices/skills/skill-name.js';

export type { SkillFrontmatter };
export type SkillFileInput = SkillFile;

/** Validated file entry ready for persistence in `skill_files`. */
export interface StoredFile {
  path: string;
  encoding: 'text' | 'base64';
  bytes: Uint8Array;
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

export const skillNamePattern = skillNameRegex;
export const skillLimits = {
  skillMdBytes: MAX_SKILL_MD_BYTES,
  files: MAX_SKILL_FILES,
  totalBytes: MAX_SKILL_TOTAL_BYTES,
} as const;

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

/** Computes a deterministic SHA-256 content hash over path-sorted skill files. */
export function skillContentHash(files: readonly StoredFile[]): string {
  const hash = createHash('sha256');
  for (const file of [...files].sort(byPath)) {
    hash.update(`${file.path}\n${file.encoding}\n${file.bytes.length}\n`).update(file.bytes);
  }
  return hash.digest('hex');
}

const headerFields = (header: SkillHeaderResult) => header.problems.map(({ field, code }) => ({ field, code }));

export interface StoredSkillHeader {
  id: string;
  encoding: string | null;
  content: Buffer | null;
}

/** Only the owning store selects the entry documents for each requested version. */
export function invalidSkillHeaders(rows: Iterable<StoredSkillHeader>): ReadonlySet<string> {
  const invalid = new Set<string>();
  for (const { id, encoding, content } of rows) {
    if (encoding !== 'text' || !content || !isUtf8(content) || !readSkillFrontmatter(content.toString('utf8')).ok) {
      invalid.add(id);
    }
  }
  return invalid;
}

/** File errors always fail. Only an intact bundle can be inspected with a rejected header. */
export function inspectSkillBundle(files: readonly SkillFileInput[]) {
  if (files.length > skillLimits.files) throw new SkillInvalid([{ field: 'files', code: 'TOO_MANY_FILES' }]);
  const fields: SkillInvalid['fields'] = [];
  const report = (field: string, code: string) => fields.push({ field, code });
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
    hiddenCharacters += countHidden(isSkillMd ? file.text.replace(/^\uFEFF/, '') : file.text);
    return { path: file.path, encoding: 'text', bytes };
  });
  if (stored.reduce((total, file) => total + file.bytes.length, 0) > skillLimits.totalBytes) {
    report('files', 'TOTAL_TOO_LARGE');
  }
  const main = files.find((file) => file.path === 'SKILL.md');
  if (!main) report('SKILL.md', 'MISSING_SKILL_MD');
  if (!main || !('text' in main)) throw new SkillInvalid(fields);
  const header = readSkillFrontmatter(main.text);
  if (fields.length || header.bodyStart === null) {
    if (header.bodyStart !== null || header.problems[0]?.code === 'FRONTMATTER_MISSING') fields.push(...headerFields(header));
    throw new SkillInvalid(fields);
  }
  return { header, files: stored.sort(byPath), contentHash: skillContentHash(stored), hiddenCharacters };
}

/** New or reusable skills must satisfy both file and YAML validation. */
export function parseSkill(files: readonly SkillFileInput[]): ParsedSkill {
  const { header, hiddenCharacters, ...bundle } = inspectSkillBundle(files);
  if (!header.ok) throw new SkillInvalid(headerFields(header));
  const { frontmatter, body, escapedHidden } = header;
  return {
    ...bundle, name: frontmatter.name, description: frontmatter.description,
    frontmatter, body, hiddenCharacters: hiddenCharacters + escapedHidden,
  };
}

/** Replace only the top-level name; keep comments, line endings and the Markdown body intact. */
export function renameSkill(skillMd: string, name: string): string {
  const span = readSkillFrontmatter(skillMd).nameSpan;
  if (!span) return skillMd;
  return skillMd.slice(0, span.start) + (span.tokenOnly ? name : `name: ${name}`) + skillMd.slice(span.end);
}
