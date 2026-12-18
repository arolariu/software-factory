import Type, { type Static } from 'typebox';
import { at, id, nullable, page, pagination, strictObject } from '../../core/schemas.js';
import {
  MAX_GENERATED_SKILL_MD_LENGTH,
  MAX_SKILL_GENERATION_DESCRIPTION_LENGTH,
  MAX_SKILL_NAME_LENGTH,
  MAX_SKILL_NOTE_LENGTH,
  NON_WHITESPACE_SKILL_DESCRIPTION_PATTERN,
  SKILL_CONTENT_HASH_PATTERN,
  SKILL_NAME_PATTERN,
  SKILL_NOTE_PATTERN,
} from './constants.js';

const count = Type.Integer({ minimum: 0 });
const version = Type.Integer({ minimum: 1 });
const sha256 = Type.String({ pattern: SKILL_CONTENT_HASH_PATTERN });
const skillName = Type.String({ pattern: SKILL_NAME_PATTERN, maxLength: MAX_SKILL_NAME_LENGTH });
const note = Type.String({ maxLength: MAX_SKILL_NOTE_LENGTH, pattern: SKILL_NOTE_PATTERN });
const path = Type.String({ minLength: 1 });

/** Single text or base64-encoded file entry inside a skill bundle. */
export const SkillFile = Type.Union([
  strictObject({ path, text: Type.String() }),
  strictObject({ path, base64: Type.String() }),
]);
export type SkillFile = Static<typeof SkillFile>;

const files = Type.Array(SkillFile, { minItems: 1 });

/** Parsed YAML frontmatter metadata from a skill's `SKILL.md` entry. */
export const SkillFrontmatter = strictObject({
  name: skillName,
  description: Type.String(),
  license: Type.Optional(Type.String()),
  compatibility: Type.Optional(Type.String()),
  metadata: Type.Optional(Type.Record(Type.String(), Type.String())),
  allowedTools: Type.Optional(Type.String()),
});
export type SkillFrontmatter = Static<typeof SkillFrontmatter>;

/** Summary row for a built-in or owner-created skill in list/detail responses. */
export const SkillRow = strictObject({
  id,
  name: skillName,
  origin: Type.Enum(['builtin', 'owner']),
  archived: Type.Boolean(),
  latestVersion: version,
  description: Type.String(),
  sourceRelease: nullable(Type.String()),
  hiddenCharacters: count,
  updatedAt: at,
});
export type SkillRow = Static<typeof SkillRow>;

/** Cursor-paginated skill catalog response. */
export const SkillPage = page(SkillRow);
export type SkillPage = Static<typeof SkillPage>;

/** Query parameters for listing active or archived skills (`GET /api/settings/skills`). */
export const SkillListQuery = strictObject({
  archived: Type.Optional(Type.Enum(['true', 'false'])),
  ...pagination,
});
export type SkillListQuery = Static<typeof SkillListQuery>;

/** Metadata summary of an immutable skill version without file bodies. */
export const SkillVersionSummary = strictObject({
  version,
  contentHash: sha256,
  author: Type.Enum(['release', 'owner']),
  note: nullable(Type.String()),
  createdAt: at,
  sourceRelease: nullable(Type.String()),
  hiddenCharacters: count,
  files: Type.Array(
    strictObject({
      path: Type.String(),
      encoding: Type.Enum(['text', 'base64']),
      bytes: count,
    }),
  ),
});
export type SkillVersionSummary = Static<typeof SkillVersionSummary>;

/** Detailed skill payload including version history and default-loadout reference counts. */
export const SkillDetail = strictObject({
  skill: SkillRow,
  versions: Type.Array(SkillVersionSummary),
  references: strictObject({ defaultLoadouts: count }),
});
export type SkillDetail = Static<typeof SkillDetail>;

const versionContents = { version, files: Type.Array(SkillFile), body: Type.String() };

/** Only an intact, previously saved version can be inspected without valid frontmatter. */
export const SkillVersionFiles = Type.Union([
  strictObject({ ...versionContents, frontmatter: SkillFrontmatter }),
  strictObject({ ...versionContents, frontmatter: Type.Null(), frontmatterProblem: Type.Literal('SKILL_NEEDS_REPAIR') }),
]);
export type SkillVersionFiles = Static<typeof SkillVersionFiles>;

/** Request payload for `POST /api/settings/skills`. */
export const CreateSkill = strictObject({
  files,
  note: Type.Optional(note),
});
export type CreateSkill = Static<typeof CreateSkill>;

/** Request payload for `POST /api/settings/skills/generate`. */
export const GenerateSkill = strictObject({
  description: Type.String({
    minLength: 1,
    maxLength: MAX_SKILL_GENERATION_DESCRIPTION_LENGTH,
    pattern: NON_WHITESPACE_SKILL_DESCRIPTION_PATTERN,
  }),
});
export type GenerateSkill = Static<typeof GenerateSkill>;

/** Response payload for `POST /api/settings/skills/generate`. */
export const GeneratedSkill = strictObject({
  skillMd: Type.String({ minLength: 1, maxLength: MAX_GENERATED_SKILL_MD_LENGTH }),
});
export type GeneratedSkill = Static<typeof GeneratedSkill>;

/** Request payload for `POST /api/settings/skills/:id/versions`. */
export const AddSkillVersion = strictObject({
  baseVersion: version,
  files,
  note: Type.Optional(note),
});
export type AddSkillVersion = Static<typeof AddSkillVersion>;

/** Request payload for `POST /api/settings/skills/:id/duplicate`. */
export const DuplicateSkill = strictObject({ name: skillName });
export type DuplicateSkill = Static<typeof DuplicateSkill>;

/** Save receipt returned when creating, duplicating, or adding a version to a skill. */
export const SkillSaved = strictObject({
  detail: SkillDetail,
  version,
  created: Type.Boolean(),
});
export type SkillSaved = Static<typeof SkillSaved>;
