import { createHash, randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import {
  AGENT_GIT_BRANCH,
  MAX_AGENT_NAME_LENGTH,
} from '../../../shared/slices/agents/constants.js';
import {
  AgentInvalid,
  agentGitPath,
  agentNameRegex,
  parseAgentMd,
  renameAgentMd,
  type ParsedAgent,
} from '../../../shared/slices/agents/format.js';
import type {
  AddAgentVersion,
  AgentDetail,
  AgentPage,
  AgentPhase,
  AgentRow,
  AgentSaved,
  AgentVersionContent,
  CreateAgent,
} from '../../../shared/slices/agents/schemas.js';
import type {
  CustomizationAuthor,
  CustomizationOrigin,
  CustomizationStoreDeps,
  RevisionProvenance,
} from '../../core/customization.js';
import { ApiFailure } from '../../core/http/problems.js';
import { runCapabilityOp } from '../../core/security/customization-audit.js';
import { logEvent } from '../../core/telemetry/logger.js';
import { createCustomizationAuditSink } from '../settings/module.js';
import { builtInAgents, type BuiltInAgent } from './builtins.js';
import { DEFAULT_AGENT_PAGE_LIMIT, MAX_AGENT_PAGE_LIMIT } from './constants.js';
import type { AgentGitMirror } from './git-mirror.js';

interface AgentRecord {
  id: string;
  name: string;
  origin: CustomizationOrigin;
  source_agent: string | null;
  version: number;
  content_hash: string;
  description: string;
  phase: AgentPhase;
  model: string | null;
  hidden_characters: number;
  source_release: string | null;
  git_branch: string;
  git_path: string;
  git_commit_sha: string | null;
  updated_at: number;
}

interface VersionRecord {
  version: number;
  content_hash: string;
  author: CustomizationAuthor;
  note: string | null;
  created_at: number;
  source_release: string | null;
  hidden_characters: number;
  git_branch: string;
  git_commit_sha: string | null;
}

interface ContentRecord {
  version: number;
  agent_md: string;
  git_branch: string;
  git_path: string;
  git_commit_sha: string | null;
}

type AgentProvenance = RevisionProvenance & { gitBranch: string; gitPath: string; gitCommitSha: string | null };

/** Dependencies for {@link createAgentStore}. */
export interface AgentStoreDeps extends CustomizationStoreDeps {
  /** Optional local Git mirror committing `.agent.md` changes to `software-factory/agents`. */
  readonly git?: AgentGitMirror | undefined;
}

const sortKeyExpr = `(CASE a.origin WHEN 'builtin' THEN '0' ELSE '1' END || '-' ||
  CASE v.phase WHEN 'planning' THEN '1' WHEN 'implementation' THEN '2' WHEN 'review' THEN '3' WHEN 'merging' THEN '4' ELSE '5' END ||
  '-' || lower(a.name))`;

const latest = `SELECT a.id, a.name, a.origin, a.source_agent, v.version, v.content_hash, v.description, v.phase, v.model,
    v.hidden_characters, v.source_release, v.git_branch, v.git_path, v.git_commit_sha,
    v.created_at AS updated_at, ${sortKeyExpr} AS sort_key
  FROM agents a JOIN agent_versions v ON v.agent_id = a.id
    AND v.version = (SELECT max(version) FROM agent_versions WHERE agent_id = a.id)`;

const iso = (ms: number) => new Date(ms).toISOString();
const contentHash = (agentMd: string) => createHash('sha256').update(agentMd, 'utf8').digest('hex');

const toRow = (agent: AgentRecord, skills: string[], tools: string[]): AgentRow => ({
  id: agent.id,
  name: agent.name,
  origin: agent.origin,
  phase: agent.phase,
  model: agent.model,
  skills,
  tools,
  latestVersion: agent.version,
  description: agent.description,
  sourceAgent: agent.source_agent,
  sourceRelease: agent.source_release,
  hiddenCharacters: agent.hidden_characters,
  gitBranch: agent.git_branch,
  gitPath: agent.git_path,
  gitCommitSha: agent.git_commit_sha,
  updatedAt: iso(agent.updated_at),
});

function parse(agentMd: string): ParsedAgent {
  try {
    return parseAgentMd(agentMd);
  } catch (error) {
    if (error instanceof AgentInvalid) throw new ApiFailure('INVALID_AGENT', undefined, error.fields);
    throw error;
  }
}

/** Creates the SQLite-backed store managing built-in and owner-authored `.agent.md` definitions. */
export function createAgentStore(db: SQLite.Database, deps: AgentStoreDeps) {
  const { assertOwner, clock = Date.now, newId = randomUUID, git } = deps;
  const audit = deps.audit ?? createCustomizationAuditSink(db);
  const branch = git?.branch ?? AGENT_GIT_BRANCH;
  const byId = db.prepare<[string], AgentRecord & { sort_key: string }>(`${latest} WHERE a.id = ?`);
  const byName = db.prepare<[string], AgentRecord & { sort_key: string }>(`${latest} WHERE lower(a.name) = lower(?)`);
  const pageAfter = db.prepare<[string, number], AgentRecord & { sort_key: string }>(
    `${latest} WHERE ${sortKeyExpr} > ? ORDER BY sort_key LIMIT ?`,
  );
  const namesOf = (table: 'agent_version_skills' | 'agent_version_tools') => db.prepare<[string], { agent_id: string; name: string }>(
    `SELECT t.agent_id, t.name FROM json_each(?) k CROSS JOIN ${table} t
      ON t.agent_id = k.value ->> 0 AND t.version = k.value ->> 1 ORDER BY t.ordinal`,
  );
  const [skillsOf, toolsOf] = [namesOf('agent_version_skills'), namesOf('agent_version_tools')];
  const versionsOf = db.prepare<[string], VersionRecord>(
    `SELECT version, content_hash, author, note, created_at, source_release, hidden_characters, git_branch, git_commit_sha
     FROM agent_versions WHERE agent_id = ? ORDER BY version DESC`,
  );
  const versionContent = db.prepare<[string, number], ContentRecord>(
    `SELECT version, agent_md, git_branch, git_path, git_commit_sha
     FROM agent_versions WHERE agent_id = ? AND version = ?`,
  );
  const insertAgent = db.prepare<[string, string, CustomizationOrigin, string | null, number]>(
    'INSERT INTO agents (id, name, origin, source_agent, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  const insertVersion = db.prepare<
    [
      string,
      number,
      string,
      string,
      AgentPhase,
      string | null,
      string,
      number,
      CustomizationAuthor,
      string | null,
      string | null,
      string,
      string,
      string | null,
      number,
    ]
  >(
    `INSERT INTO agent_versions (
      agent_id, version, content_hash, description, phase, model, agent_md,
      hidden_characters, author, source_release, note, git_branch, git_path, git_commit_sha, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertSkill = db.prepare('INSERT INTO agent_version_skills (agent_id, version, ordinal, name) VALUES (?, ?, ?, ?)');
  const insertTool = db.prepare('INSERT INTO agent_version_tools (agent_id, version, ordinal, name) VALUES (?, ?, ?, ?)');
  const deleteAgent = db.prepare<[string]>('DELETE FROM agents WHERE id = ?');

  function find(id: string): AgentRecord {
    const agent = byId.get(id);
    if (!agent) throw new ApiFailure('NOT_FOUND');
    return agent;
  }

  function editable(id: string): AgentRecord {
    const agent = find(id);
    if (agent.origin === 'builtin') throw new ApiFailure('BUILT_IN_READ_ONLY');
    return agent;
  }

  function assertNameFree(name: string): void {
    const holder = byName.get(name);
    if (holder) throw new ApiFailure('AGENT_NAME_TAKEN', undefined, undefined, holder.id);
    if (builtInAgents.some((agent) => agent.name === name)) throw new ApiFailure('AGENT_NAME_TAKEN');
  }

  function commitWrite(
    gitPath: string,
    agentMd: string,
    message: string,
  ): { gitBranch: string; gitPath: string; gitCommitSha: string | null } {
    if (!git) return { gitBranch: branch, gitPath, gitCommitSha: null };
    const committed = git.writeFile(gitPath, agentMd, message);
    return { gitBranch: committed.branch, gitPath: committed.path, gitCommitSha: committed.commitSha };
  }

  function appendVersion(
    id: string,
    version: number,
    parsed: ParsedAgent,
    agentMd: string,
    provenance: AgentProvenance,
  ): void {
    insertVersion.run(
      id,
      version,
      contentHash(agentMd),
      parsed.description,
      parsed.phase,
      parsed.model,
      agentMd,
      parsed.hiddenCharacters,
      provenance.author,
      provenance.sourceRelease,
      provenance.note,
      provenance.gitBranch,
      provenance.gitPath,
      provenance.gitCommitSha,
      provenance.at,
    );
    parsed.skills.forEach((name, index) => insertSkill.run(id, version, index + 1, name));
    parsed.tools.forEach((name, index) => insertTool.run(id, version, index + 1, name));
  }

  /** Reads the skills and tools of all these agents together. */
  function toRows(agents: readonly AgentRecord[]): AgentRow[] {
    const keys = JSON.stringify(agents.map(({ id, version }) => [id, version]));
    const read = (names: typeof skillsOf) => {
      const byAgent = Map.groupBy(names.all(keys), (row) => row.agent_id);
      return (id: string) => (byAgent.get(id) ?? []).map(({ name }) => name);
    };
    const [skills, tools] = [read(skillsOf), read(toolsOf)];
    return agents.map((agent) => toRow(agent, skills(agent.id), tools(agent.id)));
  }

  function detailOf(agent: AgentRecord): AgentDetail {
    return {
      agent: toRows([agent])[0]!,
      versions: versionsOf.all(agent.id).map((version) => ({
        version: version.version,
        contentHash: version.content_hash,
        author: version.author,
        note: version.note,
        createdAt: iso(version.created_at),
        sourceRelease: version.source_release,
        hiddenCharacters: version.hidden_characters,
        gitBranch: version.git_branch,
        gitCommitSha: version.git_commit_sha,
      })),
    };
  }

  function createOwned(
    requester: Requester,
    parsed: ParsedAgent,
    agentMd: string,
    note: string | null,
    sourceAgent: string | null,
    action: 'AGENT_CREATED' | 'AGENT_DUPLICATED',
  ): AgentSaved {
    const id = newId();
    const at = clock();
    const gitPath = agentGitPath(parsed.name, 'owner');
    const commitMsg =
      note?.trim() || `${action === 'AGENT_DUPLICATED' ? 'Duplicate' : 'Create'} agent ${parsed.name} (v1)`;
    const gitMeta = commitWrite(gitPath, agentMd, commitMsg);
    insertAgent.run(id, parsed.name, 'owner', sourceAgent, at);
    appendVersion(id, 1, parsed, agentMd, {
      author: 'owner',
      sourceRelease: null,
      note,
      ...gitMeta,
      at,
    });
    audit({ actor: requester.id, action, objectType: 'agent', objectId: id, version: 1 }, at);
    return { detail: detailOf(find(id)), version: 1, created: true };
  }

  return {
    list(requester: Requester, query: { cursor?: string; limit?: number } = {}): AgentPage {
      assertOwner(requester);
      const limit = Math.min(query.limit ?? DEFAULT_AGENT_PAGE_LIMIT, MAX_AGENT_PAGE_LIMIT);
      const after = query.cursor === undefined ? '' : Buffer.from(query.cursor, 'base64url').toString('utf8');
      const rows = pageAfter.all(after, limit + 1);
      const slice = rows.slice(0, limit);
      const last = slice.at(-1);
      return {
        items: toRows(slice),
        nextCursor: rows.length > limit && last ? Buffer.from(last.sort_key, 'utf8').toString('base64url') : null,
      };
    },

    detail(requester: Requester, id: string): AgentDetail {
      assertOwner(requester);
      return detailOf(find(id));
    },

    readVersion(requester: Requester, id: string, version: number): AgentVersionContent {
      assertOwner(requester);
      const record = versionContent.get(id, version);
      if (!record) throw new ApiFailure('NOT_FOUND');
      const parsed = parseAgentMd(record.agent_md);
      return {
        version: record.version,
        agentMd: record.agent_md,
        frontmatter: parsed.frontmatter,
        body: parsed.body,
        gitBranch: record.git_branch,
        gitPath: record.git_path,
        gitCommitSha: record.git_commit_sha,
      };
    },

    create(requester: Requester, input: CreateAgent): AgentSaved {
      return runCapabilityOp('agent', 'create', () =>
        db
          .transaction(() => {
            assertOwner(requester);
            const parsed = parse(input.agentMd);
            assertNameFree(parsed.name);
            return createOwned(requester, parsed, input.agentMd, input.note ?? null, null, 'AGENT_CREATED');
          })
          .immediate(),
      );
    },

    addVersion(requester: Requester, id: string, input: AddAgentVersion): AgentSaved {
      return runCapabilityOp(
        'agent',
        'add_version',
        () =>
          db
            .transaction(() => {
              assertOwner(requester);
              const agent = editable(id);
              if (input.baseVersion !== agent.version) throw new ApiFailure('AGENT_CHANGED');
              const parsed = parse(input.agentMd);
              if (parsed.name !== agent.name) {
                throw new ApiFailure('INVALID_AGENT', undefined, [{ field: 'name', code: 'NAME_MISMATCH' }]);
              }
              if (contentHash(input.agentMd) === agent.content_hash) {
                return { detail: detailOf(agent), version: agent.version, created: false };
              }
              const nextVersion = agent.version + 1;
              const at = clock();
              const gitPath = agentGitPath(agent.name, 'owner');
              const commitMsg = input.note?.trim() || `Update agent ${agent.name} (v${nextVersion})`;
              const gitMeta = commitWrite(gitPath, input.agentMd, commitMsg);
              appendVersion(id, nextVersion, parsed, input.agentMd, {
                author: 'owner',
                sourceRelease: null,
                note: input.note ?? null,
                ...gitMeta,
                at,
              });
              audit(
                {
                  actor: requester.id,
                  action: 'AGENT_VERSION_ADDED',
                  objectType: 'agent',
                  objectId: id,
                  version: nextVersion,
                },
                at,
              );
              return { detail: detailOf(find(id)), version: nextVersion, created: true };
            })
            .immediate(),
        id,
      );
    },

    duplicate(requester: Requester, id: string, name: string): AgentSaved {
      return runCapabilityOp(
        'agent',
        'duplicate',
        () =>
          db
            .transaction(() => {
              assertOwner(requester);
              const source = find(id);
              if (name.length > MAX_AGENT_NAME_LENGTH || !agentNameRegex.test(name)) {
                throw new ApiFailure('INVALID_AGENT', undefined, [{ field: 'name', code: 'NAME_INVALID' }]);
              }
              assertNameFree(name);
              const sourceVersion = versionContent.get(source.id, source.version);
              if (!sourceVersion) throw new ApiFailure('NOT_FOUND');
              const nextAgentMd = renameAgentMd(sourceVersion.agent_md, name);
              const note = `Duplicated from ${source.name} v${source.version}`;
              return createOwned(
                requester,
                parse(nextAgentMd),
                nextAgentMd,
                note,
                source.name,
                'AGENT_DUPLICATED',
              );
            })
            .immediate(),
        id,
      );
    },

    remove(requester: Requester, id: string): void {
      runCapabilityOp(
        'agent',
        'remove',
        () => {
          db.transaction(() => {
            assertOwner(requester);
            const agent = editable(id);
            git?.deleteFile(agent.git_path, `Delete agent ${agent.name}`);
            deleteAgent.run(id);
            audit(
              { actor: requester.id, action: 'AGENT_DELETED', objectType: 'agent', objectId: id },
              clock(),
            );
          }).immediate();
        },
        id,
      );
    },

    seedBuiltIns(agents: readonly BuiltInAgent[], release: string): void {
      db.transaction(() => {
        const at = clock();
        const pending: {
          parsed: ParsedAgent;
          agentMd: string;
          existing: (AgentRecord & { sort_key: string }) | undefined;
          id: string;
          version: number;
          gitPath: string;
        }[] = [];
        for (const entry of agents) {
          const parsed = parseAgentMd(entry.agentMd);
          const existing = byName.get(parsed.name);
          if (existing?.origin === 'owner') {
            logEvent('warn', 'BUILT_IN_AGENT_NAME_IN_USE', {
              'capability.kind': 'agent',
              'capability.action': 'seed',
            });
            continue;
          }
          const hash = contentHash(entry.agentMd);
          if (existing?.content_hash === hash) continue;
          pending.push({
            parsed,
            agentMd: entry.agentMd,
            existing,
            id: existing?.id ?? newId(),
            version: (existing?.version ?? 0) + 1,
            gitPath: agentGitPath(parsed.name, 'builtin'),
          });
        }
        if (pending.length === 0) return;
        const commitSha = git
          ? git.writeBatch(
              pending.map(({ gitPath, agentMd }) => ({ path: gitPath, content: agentMd })),
              `Seed factory default agents (${release})`,
            )
          : null;
        for (const item of pending) {
          if (!item.existing) insertAgent.run(item.id, item.parsed.name, 'builtin', null, at);
          appendVersion(item.id, item.version, item.parsed, item.agentMd, {
            author: 'release',
            sourceRelease: release,
            note: null,
            gitBranch: branch,
            gitPath: item.gitPath,
            gitCommitSha: commitSha,
            at,
          });
          audit(
            {
              actor: 'release',
              action: 'BUILT_IN_SEEDED',
              objectType: 'agent',
              objectId: item.id,
              version: item.version,
            },
            at,
          );
        }
      }).immediate();
    },
  };
}

/** Store interface returned by {@link createAgentStore}. */
export type AgentStore = ReturnType<typeof createAgentStore>;
