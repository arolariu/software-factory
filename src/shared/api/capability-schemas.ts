import Type, { type Static, type TSchema } from 'typebox';
import { at, id, page, pagination, strictObject } from './schemas.js';

const nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const count = Type.Integer({ minimum: 0 });
const version = Type.Integer({ minimum: 1 });
const skillName = Type.String({ pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$', maxLength: 64 });
const note = Type.String({ maxLength: 500, pattern: '^[^\\u0000]*$' });
// Path lengths, file counts and sizes are left to the skill parser, which reports them as field codes.
const path = Type.String({ minLength: 1 });

export const SkillFile = Type.Union([strictObject({ path, text: Type.String() }), strictObject({ path, base64: Type.String() })]);
export type SkillFile = Static<typeof SkillFile>;
const files = Type.Array(SkillFile, { minItems: 1 });

export const SkillFrontmatter = strictObject({
  name: skillName,
  description: Type.String(),
  license: Type.Optional(Type.String()),
  compatibility: Type.Optional(Type.String()),
  metadata: Type.Optional(Type.Record(Type.String(), Type.String())),
  allowedTools: Type.Optional(Type.String()),
});
export type SkillFrontmatter = Static<typeof SkillFrontmatter>;

export const SkillRow = strictObject({
  id, name: skillName, origin: Type.Enum(['builtin', 'owner']), archived: Type.Boolean(), latestVersion: version,
  description: Type.String(), sourceRelease: nullable(Type.String()), hiddenCharacters: count, updatedAt: at,
});
export type SkillRow = Static<typeof SkillRow>;

export const SkillPage = page(SkillRow);
export type SkillPage = Static<typeof SkillPage>;

export const SkillListQuery = strictObject({ archived: Type.Optional(Type.Enum(['true', 'false'])), ...pagination });
export type SkillListQuery = Static<typeof SkillListQuery>;

export const SkillVersionSummary = strictObject({
  version, contentHash: Type.String({ pattern: '^[0-9a-f]{64}$' }), author: Type.Enum(['release', 'owner']),
  note: nullable(Type.String()), createdAt: at, sourceRelease: nullable(Type.String()), hiddenCharacters: count,
  files: Type.Array(strictObject({ path: Type.String(), encoding: Type.Enum(['text', 'base64']), bytes: count })),
});
export type SkillVersionSummary = Static<typeof SkillVersionSummary>;

export const SkillDetail = strictObject({
  skill: SkillRow, versions: Type.Array(SkillVersionSummary), references: strictObject({ defaultLoadouts: count }),
});
export type SkillDetail = Static<typeof SkillDetail>;

export const SkillVersionFiles = strictObject({
  version, files: Type.Array(SkillFile), frontmatter: SkillFrontmatter, body: Type.String(),
});
export type SkillVersionFiles = Static<typeof SkillVersionFiles>;

export const CreateSkill = strictObject({ files, note: Type.Optional(note) });
export type CreateSkill = Static<typeof CreateSkill>;

export const AddSkillVersion = strictObject({ baseVersion: version, files, note: Type.Optional(note) });
export type AddSkillVersion = Static<typeof AddSkillVersion>;

export const DuplicateSkill = strictObject({ name: skillName });
export type DuplicateSkill = Static<typeof DuplicateSkill>;

export const SkillSaved = strictObject({ detail: SkillDetail, version, created: Type.Boolean() });
export type SkillSaved = Static<typeof SkillSaved>;
