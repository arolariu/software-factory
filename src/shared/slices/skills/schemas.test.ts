import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import {
  AddSkillVersion,
  CreateSkill,
  DuplicateSkill,
  GenerateSkill,
  GeneratedSkill,
  SkillFile,
  SkillListQuery,
  SkillSaved,
  SkillVersionFiles,
} from './schemas.js';
import { isValidSkillName, SKILL_NAME_PATTERN, skillNamePattern } from './skill-name.js';

const at = '1970-01-01T00:00:01.000Z';
const row = {
  id: 'id-1',
  name: 'pdf-tools',
  origin: 'owner',
  archived: false,
  latestVersion: 1,
  description: 'Work with PDFs.',
  sourceRelease: null,
  hiddenCharacters: 0,
  updatedAt: at,
};
const file = { path: 'SKILL.md', encoding: 'text', bytes: 52 };
const summary = {
  version: 1,
  contentHash: 'a'.repeat(64),
  author: 'owner',
  note: null,
  createdAt: at,
  sourceRelease: null,
  hiddenCharacters: 0,
  files: [file],
};
const saved = { detail: { skill: row, versions: [summary], references: { defaultLoadouts: 0 } }, version: 1, created: true };
const withDetail = (detail: object) => ({ ...saved, detail: { ...saved.detail, ...detail } });

describe('skills shared schemas', () => {
  it('validates skill-name pattern helper', () => {
    expect(SKILL_NAME_PATTERN).toBe(skillNamePattern);
    expect(isValidSkillName('pdf-tools')).toBe(true);
    expect(isValidSkillName('a'.repeat(64))).toBe(true);
    expect(isValidSkillName('a'.repeat(65))).toBe(false);
    expect(isValidSkillName('Bad-Name')).toBe(false);
    expect(isValidSkillName('-leading')).toBe(false);
  });

  it('accepts a saved skill and refuses any extra property', () => {
    expect(Value.Check(SkillSaved, saved)).toBe(true);
    expect(Value.Check(SkillSaved, { ...saved, extra: true })).toBe(false);
    expect(Value.Check(SkillSaved, withDetail({ extra: true }))).toBe(false);
    expect(Value.Check(SkillSaved, withDetail({ skill: { ...row, extra: true } }))).toBe(false);
    expect(Value.Check(SkillSaved, withDetail({ versions: [{ ...summary, extra: true }] }))).toBe(false);
    expect(Value.Check(SkillSaved, withDetail({ versions: [{ ...summary, files: [{ ...file, extra: true }] }] }))).toBe(false);
    expect(Value.Check(SkillSaved, withDetail({ references: { defaultLoadouts: 0, extra: true } }))).toBe(false);
    expect(Value.Check(SkillSaved, withDetail({ versions: [{ ...summary, files: [{ ...file, bytes: 1.5 }] }] }))).toBe(false);
  });

  it('takes a file as text or as base64, never both', () => {
    expect(Value.Check(SkillFile, { path: 'SKILL.md', text: 'x' })).toBe(true);
    expect(Value.Check(SkillFile, { path: 'logo.png', base64: 'AA==' })).toBe(true);
    expect(Value.Check(SkillFile, { path: 'SKILL.md', text: 'x', base64: 'AA==' })).toBe(false);
    expect(Value.Check(SkillFile, { path: '', text: 'x' })).toBe(false);
    expect(Value.Check(SkillFile, { path: `${'a/'.repeat(300)}x`, text: 'x' })).toBe(true);
  });

  it('leaves file counts and sizes to the parser, but bounds notes and refuses NUL in them', () => {
    const files = [{ path: 'SKILL.md', text: 'x' }];
    expect(Value.Check(CreateSkill, { files })).toBe(true);
    expect(Value.Check(CreateSkill, { files: [] })).toBe(false);
    expect(Value.Check(CreateSkill, { files: Array.from({ length: 101 }, (_, index) => ({ path: `f${index}`, text: '' })) })).toBe(true);
    expect(Value.Check(CreateSkill, { files, note: 'n'.repeat(500) })).toBe(true);
    expect(Value.Check(CreateSkill, { files, note: 'n'.repeat(501) })).toBe(false);
    expect(Value.Check(CreateSkill, { files, note: 'a\u0000b' })).toBe(false);
    expect(Value.Check(AddSkillVersion, { baseVersion: 1, files, note: 'Edited.' })).toBe(true);
    expect(Value.Check(AddSkillVersion, { baseVersion: 0, files })).toBe(false);
    expect(Value.Check(AddSkillVersion, { baseVersion: 1, files, note: 'a\u0000b' })).toBe(false);
  });

  it('validates duplicate, list query, version files, and AI generation schemas', () => {
    expect(Value.Check(DuplicateSkill, { name: 'my-planner' })).toBe(true);
    expect(Value.Check(DuplicateSkill, { name: 'a'.repeat(64) })).toBe(true);
    expect(Value.Check(DuplicateSkill, { name: 'a'.repeat(65) })).toBe(false);
    expect(Value.Check(DuplicateSkill, { name: 'x\nlicense: evil' })).toBe(false);
    expect(Value.Check(SkillListQuery, { archived: 'true', cursor: 'cGRmLXRvb2xz', limit: '100' })).toBe(true);
    expect(Value.Check(SkillListQuery, { archived: 'yes' })).toBe(false);

    const version = {
      version: 1,
      files: [{ path: 'SKILL.md', text: 'x' }],
      body: 'Body',
      frontmatter: { name: 'pdf-tools', description: 'D.', license: 'MIT', metadata: { author: 'me' } },
    };
    expect(Value.Check(SkillVersionFiles, version)).toBe(true);
    const repair = { ...version, frontmatter: null, frontmatterProblem: 'SKILL_NEEDS_REPAIR' };
    expect(Value.Check(SkillVersionFiles, repair)).toBe(true);
    expect(Value.Check(SkillVersionFiles, { ...version, frontmatter: null })).toBe(false);
    expect(Value.Check(SkillVersionFiles, { ...repair, frontmatter: version.frontmatter })).toBe(false);
    expect(Value.Check(SkillVersionFiles, { ...repair, frontmatterProblem: 'UNRECOGNIZED' })).toBe(false);
    expect(Value.Check(SkillVersionFiles, { ...version, frontmatter: { ...version.frontmatter, metadata: { author: 1 } } })).toBe(false);
    expect(Value.Check(SkillVersionFiles, { ...version, frontmatter: { ...version.frontmatter, extra: 'x' } })).toBe(false);

    expect(Value.Check(GenerateSkill, { description: 'Review TypeScript pull requests' })).toBe(true);
    expect(Value.Check(GenerateSkill, { description: '   ' })).toBe(false);
    expect(Value.Check(GeneratedSkill, { skillMd: '---\nname: x\ndescription: y\n---\nBody' })).toBe(true);
    expect(Value.Check(GeneratedSkill, { skillMd: '' })).toBe(false);
  });
});
