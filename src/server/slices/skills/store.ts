import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import { MAX_SKILL_NAME_LENGTH } from '../../../shared/slices/skills/constants.js';
import type {
  AddSkillVersion,
  CreateSkill,
  SkillDetail,
  SkillFile,
  SkillPage,
  SkillRow,
  SkillSaved,
  SkillVersionFiles,
} from '../../../shared/slices/skills/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { runCapabilityOp, type CustomizationAuditSink } from '../../core/security/customization-audit.js';
import { logEvent } from '../../core/telemetry/logger.js';
import { createCustomizationAuditSink } from '../settings/module.js';
import { builtInSkills, type BuiltInSkill } from './builtins.js';
import { DEFAULT_SKILL_PAGE_LIMIT, MAX_SKILL_PAGE_LIMIT } from './constants.js';
import {
  inspectSkillBundle,
  invalidSkillHeaders,
  parseSkill,
  renameSkill,
  SkillInvalid,
  skillNamePattern,
  type ParsedSkill,
  type SkillFileInput,
  type StoredSkillHeader,
} from './format.js';

type Origin = 'builtin' | 'owner';
type Author = 'release' | 'owner';
type Encoding = 'text' | 'base64';

interface SkillRecord {
  id: string;
  name: string;
  origin: Origin;
  archived_at: number | null;
  version: number;
  content_hash: string;
  description: string;
  hidden_characters: number;
  source_release: string | null;
  updated_at: number;
  loadouts: number;
}

interface VersionRecord {
  version: number;
  content_hash: string;
  author: Author;
  note: string | null;
  created_at: number;
  source_release: string | null;
  hidden_characters: number;
}

interface ContentRecord {
  path: string;
  encoding: Encoding;
  content: Buffer;
}

interface Provenance {
  author: Author;
  sourceRelease: string | null;
  note: string | null;
  at: number;
}

/** Snapshot of a skill's latest version consumed by default/run loadout resolution. */
export interface LatestSkillVersion {
  id: string;
  name: string;
  origin: Origin;
  archived: boolean;
  version: number;
  contentHash: string;
  hiddenCharacters: number;
}

/** Dependencies for {@link createSkillStore}. */
export interface SkillStoreDeps {
  /** Asserts that `requester` is the singleton instance owner, throwing `ApiFailure('ACCESS_DENIED')` otherwise. */
  readonly assertOwner: (requester: Requester) => void;
  /** Optional clock override (ms). */
  readonly clock?: (() => number) | undefined;
  /** Optional UUID generator override. */
  readonly newId?: (() => string) | undefined;
  /** Optional audit sink recording metadata-only rows into `management_audit`. */
  readonly audit?: CustomizationAuditSink | undefined;
}

const latest = `SELECT s.id, s.name, s.origin, s.archived_at, v.version, v.content_hash, v.description, v.hidden_characters,
    v.source_release, v.created_at AS updated_at,
    (SELECT count(*) FROM default_loadout_skills d WHERE d.skill_id = s.id) AS loadouts
  FROM skills s JOIN skill_versions v ON v.skill_id = s.id
    AND v.version = (SELECT max(version) FROM skill_versions WHERE skill_id = s.id)`;

const iso = (ms: number) => new Date(ms).toISOString();
const toFile = ({ path, encoding, content }: ContentRecord): SkillFile =>
  encoding === 'text' ? { path, text: content.toString('utf8') } : { path, base64: content.toString('base64') };
const toRow = (skill: SkillRecord): SkillRow => ({
  id: skill.id,
  name: skill.name,
  origin: skill.origin,
  archived: skill.archived_at !== null,
  latestVersion: skill.version,
  description: skill.description,
  sourceRelease: skill.source_release,
  hiddenCharacters: skill.hidden_characters,
  updatedAt: iso(skill.updated_at),
});

function parse(files: readonly SkillFileInput[]): ParsedSkill {
  try {
    return parseSkill(files);
  } catch (error) {
    if (error instanceof SkillInvalid) throw new ApiFailure('INVALID_SKILL', undefined, error.fields);
    throw error;
  }
}

/** Creates the SQLite-backed store managing built-in and owner-authored skills and versions. */
export function createSkillStore(db: SQLite.Database, deps: SkillStoreDeps) {
  const { assertOwner, clock = Date.now, newId = randomUUID } = deps;
  const audit = deps.audit ?? createCustomizationAuditSink(db);
  const all = db.prepare<[], SkillRecord>(latest);
  const byId = db.prepare<[string], SkillRecord>(`${latest} WHERE s.id = ?`);
  const byName = db.prepare<[string], SkillRecord>(`${latest} WHERE lower(s.name) = lower(?)`);
  const pageAfter = db.prepare<[number, string, number], SkillRecord>(
    `${latest} WHERE (s.archived_at IS NOT NULL) = ? AND s.name > ? ORDER BY s.name LIMIT ?`,
  );
  const versionsOf = db.prepare<[string], VersionRecord>(
    `SELECT version, content_hash, author, note, created_at,
    source_release, hidden_characters FROM skill_versions WHERE skill_id = ? ORDER BY version DESC`,
  );
  const fileSizes = db.prepare<[string, number], { path: string; encoding: Encoding; bytes: number }>(
    'SELECT path, encoding, length(content) AS bytes FROM skill_files WHERE skill_id = ? AND version = ? ORDER BY path',
  );
  const contents = db.prepare<[string, number], ContentRecord>(
    'SELECT path, encoding, content FROM skill_files WHERE skill_id = ? AND version = ? ORDER BY path',
  );
  const versionHash = db.prepare<[string, number], { content_hash: string }>(
    'SELECT content_hash FROM skill_versions WHERE skill_id = ? AND version = ?',
  );
  const selectedHeaders = db.prepare<[string], StoredSkillHeader>(
    `SELECT selected.key AS id, f.encoding, f.content FROM json_each(?) selected
     LEFT JOIN skill_files f ON f.skill_id = selected.key AND f.version = selected.value AND f.path = 'SKILL.md'`,
  );
  const insertSkill = db.prepare<[string, string, Origin, number]>(
    'INSERT INTO skills (id, name, origin, created_at) VALUES (?, ?, ?, ?)',
  );
  const insertVersion = db.prepare<
    [string, number, string, string, number, Author, string | null, string | null, number]
  >(
    `INSERT INTO skill_versions (skill_id, version, content_hash, description, hidden_characters, author, source_release,
      note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertFile = db.prepare<[string, number, string, Encoding, Uint8Array]>(
    'INSERT INTO skill_files (skill_id, version, path, encoding, content) VALUES (?, ?, ?, ?, ?)',
  );
  const setArchivedAt = db.prepare<[number | null, string]>('UPDATE skills SET archived_at = ? WHERE id = ?');
  const deleteSkill = db.prepare<[string]>('DELETE FROM skills WHERE id = ?');

  function find(id: string): SkillRecord {
    const skill = byId.get(id);
    if (!skill) throw new ApiFailure('NOT_FOUND');
    return skill;
  }

  function editable(id: string): SkillRecord {
    const skill = find(id);
    if (skill.origin === 'builtin') throw new ApiFailure('BUILT_IN_READ_ONLY');
    return skill;
  }

  function assertNameFree(name: string): void {
    const holder = byName.get(name);
    if (holder) throw new ApiFailure('SKILL_NAME_TAKEN', undefined, undefined, holder.id);
    if (builtInSkills.some((skill) => skill.name === name)) throw new ApiFailure('SKILL_NAME_TAKEN');
  }

  function appendVersion(id: string, version: number, parsed: ParsedSkill, { author, sourceRelease, note, at }: Provenance) {
    insertVersion.run(id, version, parsed.contentHash, parsed.description, parsed.hiddenCharacters, author, sourceRelease, note, at);
    for (const file of parsed.files) insertFile.run(id, version, file.path, file.encoding, file.bytes);
  }

  function detailOf(skill: SkillRecord): SkillDetail {
    return {
      skill: toRow(skill),
      versions: versionsOf.all(skill.id).map((version) => ({
        version: version.version,
        contentHash: version.content_hash,
        author: version.author,
        note: version.note,
        createdAt: iso(version.created_at),
        sourceRelease: version.source_release,
        hiddenCharacters: version.hidden_characters,
        files: fileSizes.all(skill.id, version.version),
      })),
      references: { defaultLoadouts: skill.loadouts },
    };
  }

  function createOwned(
    requester: Requester,
    parsed: ParsedSkill,
    note: string | null,
    action: 'SKILL_CREATED' | 'SKILL_DUPLICATED',
  ): SkillSaved {
    const id = newId();
    const at = clock();
    insertSkill.run(id, parsed.name, 'owner', at);
    appendVersion(id, 1, parsed, { author: 'owner', sourceRelease: null, note, at });
    audit({ actor: requester.id, action, objectType: 'skill', objectId: id, version: 1 }, at);
    return { detail: detailOf(find(id)), version: 1, created: true };
  }

  function setArchived(
    requester: Requester,
    id: string,
    action: 'SKILL_ARCHIVED' | 'SKILL_RESTORED',
  ): SkillDetail {
    return runCapabilityOp(
      'skill',
      action === 'SKILL_ARCHIVED' ? 'archive' : 'restore',
      () =>
        db
          .transaction(() => {
            assertOwner(requester);
            const skill = editable(id);
            const archive = action === 'SKILL_ARCHIVED';
            if ((skill.archived_at !== null) !== archive) {
              const at = clock();
              setArchivedAt.run(archive ? at : null, id);
              audit({ actor: requester.id, action, objectType: 'skill', objectId: id }, at);
            }
            return detailOf(find(id));
          })
          .immediate(),
      id,
    );
  }

  function inspectVersion(requester: Requester, id: string, version: number): SkillVersionFiles {
    assertOwner(requester);
    const expected = versionHash.get(id, version);
    if (!expected) throw new ApiFailure('NOT_FOUND');
    const rows = contents.all(id, version);
    if (rows.some((row) => row.encoding === 'text' && !isUtf8(row.content))) throw new ApiFailure('INTERNAL_ERROR');
    const files = rows.map(toFile);
    try {
      const { header, contentHash } = inspectSkillBundle(files);
      if (contentHash !== expected.content_hash) throw new ApiFailure('INTERNAL_ERROR');
      const data = { version, files, body: header.body };
      return header.ok
        ? { ...data, frontmatter: header.frontmatter }
        : { ...data, frontmatter: null, frontmatterProblem: 'SKILL_NEEDS_REPAIR' };
    } catch (error) {
      if (error instanceof SkillInvalid) throw new ApiFailure('INTERNAL_ERROR');
      throw error;
    }
  }

  function readVersion(requester: Requester, id: string, version: number) {
    const data = inspectVersion(requester, id, version);
    if (data.frontmatter === null) {
      throw new ApiFailure('INVALID_SKILL', undefined, [{ field: 'SKILL.md', code: data.frontmatterProblem }]);
    }
    return data;
  }

  return {
    list(requester: Requester, query: { archived?: boolean; cursor?: string; limit?: number }): SkillPage {
      assertOwner(requester);
      const limit = Math.min(query.limit ?? DEFAULT_SKILL_PAGE_LIMIT, MAX_SKILL_PAGE_LIMIT);
      const after = query.cursor === undefined ? '' : Buffer.from(query.cursor, 'base64url').toString('utf8');
      const rows = pageAfter.all(query.archived ? 1 : 0, after, limit + 1);
      const items = rows.slice(0, limit).map(toRow);
      const last = items.at(-1);
      return {
        items,
        nextCursor: rows.length > limit && last ? Buffer.from(last.name).toString('base64url') : null,
      };
    },

    detail(requester: Requester, id: string): SkillDetail {
      assertOwner(requester);
      return detailOf(find(id));
    },

    inspectVersion,
    readVersion,

    create(requester: Requester, input: CreateSkill): SkillSaved {
      return runCapabilityOp('skill', 'create', () =>
        db
          .transaction(() => {
            assertOwner(requester);
            const parsed = parse(input.files);
            assertNameFree(parsed.name);
            return createOwned(requester, parsed, input.note ?? null, 'SKILL_CREATED');
          })
          .immediate(),
      );
    },

    addVersion(requester: Requester, id: string, input: AddSkillVersion): SkillSaved {
      return runCapabilityOp(
        'skill',
        'add_version',
        () =>
          db
            .transaction(() => {
              assertOwner(requester);
              const skill = editable(id);
              if (input.baseVersion !== skill.version) throw new ApiFailure('SKILL_CHANGED');
              const parsed = parse(input.files);
              if (parsed.name !== skill.name) {
                throw new ApiFailure('INVALID_SKILL', undefined, [{ field: 'name', code: 'NAME_MISMATCH' }]);
              }
              if (parsed.contentHash === skill.content_hash) {
                return { detail: detailOf(skill), version: skill.version, created: false };
              }
              const version = skill.version + 1;
              const at = clock();
              appendVersion(id, version, parsed, {
                author: 'owner',
                sourceRelease: null,
                note: input.note ?? null,
                at,
              });
              audit(
                { actor: requester.id, action: 'SKILL_VERSION_ADDED', objectType: 'skill', objectId: id, version },
                at,
              );
              return { detail: detailOf(find(id)), version, created: true };
            })
            .immediate(),
        id,
      );
    },

    duplicate(requester: Requester, id: string, name: string): SkillSaved {
      return runCapabilityOp(
        'skill',
        'duplicate',
        () =>
          db
            .transaction(() => {
              assertOwner(requester);
              const source = find(id);
              if (name.length > MAX_SKILL_NAME_LENGTH || !skillNamePattern.test(name)) {
                throw new ApiFailure('INVALID_SKILL', undefined, [{ field: 'name', code: 'NAME_INVALID' }]);
              }
              assertNameFree(name);
              const files = readVersion(requester, source.id, source.version).files.map((file) =>
                file.path === 'SKILL.md' && 'text' in file ? { ...file, text: renameSkill(file.text, name) } : file,
              );
              const note = `Duplicated from ${source.name} v${source.version}`;
              return createOwned(requester, parse(files), note, 'SKILL_DUPLICATED');
            })
            .immediate(),
        id,
      );
    },

    archive: (requester: Requester, id: string) => setArchived(requester, id, 'SKILL_ARCHIVED'),
    restore: (requester: Requester, id: string) => setArchived(requester, id, 'SKILL_RESTORED'),

    remove(requester: Requester, id: string): void {
      runCapabilityOp(
        'skill',
        'remove',
        () => {
          db.transaction(() => {
            assertOwner(requester);
            const skill = editable(id);
            if (skill.loadouts > 0) throw new ApiFailure('SKILL_IN_USE');
            deleteSkill.run(id);
            audit(
              { actor: requester.id, action: 'SKILL_DELETED', objectType: 'skill', objectId: id },
              clock(),
            );
          }).immediate();
        },
        id,
      );
    },

    seedBuiltIns(skills: readonly BuiltInSkill[], release: string): void {
      db.transaction(() => {
        const at = clock();
        for (const skill of skills) {
          const parsed = parseSkill(skill.files);
          const existing = byName.get(parsed.name);
          if (existing?.origin === 'owner') {
            logEvent('warn', 'BUILT_IN_SKILL_NAME_IN_USE');
            continue;
          }
          if (existing?.content_hash === parsed.contentHash) continue;
          const id = existing?.id ?? newId();
          const version = (existing?.version ?? 0) + 1;
          if (!existing) insertSkill.run(id, parsed.name, 'builtin', at);
          appendVersion(id, version, parsed, { author: 'release', sourceRelease: release, note: null, at });
          audit(
            { actor: 'release', action: 'BUILT_IN_SEEDED', objectType: 'skill', objectId: id, version },
            at,
          );
        }
      }).immediate();
    },

    needsSkillRepair(selected: ReadonlyMap<string, number>) {
      return invalidSkillHeaders(selectedHeaders.iterate(JSON.stringify(Object.fromEntries(selected))));
    },

    latestVersions(): Map<string, LatestSkillVersion> {
      return new Map(
        all.all().map((skill) => [
          skill.id,
          {
            id: skill.id,
            name: skill.name,
            origin: skill.origin,
            archived: skill.archived_at !== null,
            version: skill.version,
            contentHash: skill.content_hash,
            hiddenCharacters: skill.hidden_characters,
          },
        ]),
      );
    },
  };
}

/** Store interface returned by {@link createSkillStore}. */
export type SkillStore = ReturnType<typeof createSkillStore>;
