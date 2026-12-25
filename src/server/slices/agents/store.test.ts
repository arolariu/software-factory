import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logs } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import type SQLite from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { AGENT_GIT_BRANCH, serializeAgentMd } from '../../../shared/slices/agents/format.js';
import { ApiFailure } from '../../core/http/problems.js';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import { createOwnerAssertion } from '../settings/module.js';
import { builtInAgents } from './builtins.js';
import { createAgentGitMirror } from './git-mirror.js';
import { createAgentStore, type AgentStoreDeps } from './store.js';

const owner = { id: 'owner-1' };
const outsider = { id: 'other-1' };

function setupDb(verbose?: () => void) {
  const db = openMigratedTestDb({ verbose });
  db.exec(`INSERT INTO users VALUES ('owner-1'), ('other-1');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('owner-id','owner-1','github','portal:github.com','42');
    INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('owner-grant','owner-1','owner-id','github.com','portal','app','ref');
    INSERT INTO management_owner VALUES (1,'github','github.com','42','app');`);
  return db;
}

const makeStore = (db: SQLite.Database, deps: Omit<AgentStoreDeps, 'assertOwner'> = {}) =>
  createAgentStore(db, { assertOwner: createOwnerAssertion(db), ...deps });

const sampleMd = (name = 'security-auditor', body = 'Check auth boundaries.') =>
  serializeAgentMd({
    name,
    description: 'Audits authentication and vault writes.',
    phase: 'review',
    model: null,
    skills: ['threat-model'],
    tools: ['github.pull_read'],
    body,
  });

describe('agent-store', () => {
  it('seeds the 4 factory-managed phase defaults with factory-configured models and blocks edits/deletes', () => {
    const db = setupDb();
    try {
      const store = makeStore(db, { clock: () => 1_700_000_000_000 });
      store.seedBuiltIns(builtInAgents, 'rel-1');
      store.seedBuiltIns(builtInAgents, 'rel-1');

      const listed = store.list(owner);
      expect(listed.items.map((item) => [item.name, item.phase, item.origin, item.model])).toEqual([
        ['planner', 'planning', 'builtin', null],
        ['implementer', 'implementation', 'builtin', null],
        ['reviewer', 'review', 'builtin', null],
        ['merger', 'merging', 'builtin', null],
      ]);

      const planner = listed.items[0]!;
      expect(planner.latestVersion).toBe(1);
      expect(planner.gitBranch).toBe(AGENT_GIT_BRANCH);
      expect(planner.gitPath).toBe('agents/defaults/planner.agent.md');

      expect(() => store.remove(owner, planner.id)).toThrow(ApiFailure);
      try { store.remove(owner, planner.id); } catch (e) { expect((e as ApiFailure).code).toBe('BUILT_IN_READ_ONLY'); }

      try {
        store.addVersion(owner, planner.id, { baseVersion: 1, agentMd: sampleMd('planner') });
        expect.unreachable();
      } catch (e) {
        expect((e as ApiFailure).code).toBe('BUILT_IN_READ_ONLY');
      }

      try { store.list(outsider); expect.unreachable(); } catch (e) { expect((e as ApiFailure).code).toBe('ACCESS_DENIED'); }
    } finally {
      db.close();
    }
  });

  it('supports create, inspect, versioned edit, duplicate from default, delete, and real git branch commits', () => {
    const db = setupDb();
    const dir = mkdtempSync(join(tmpdir(), 'factory-agent-store-'));
    let now = 1_700_000_000_000;
    try {
      const git = createAgentGitMirror(dir);
      const store = makeStore(db, { clock: () => (now += 1_000), git });
      store.seedBuiltIns(builtInAgents, 'rel-1');

      const created = store.create(owner, { agentMd: sampleMd('security-auditor'), note: 'Initial version' });
      expect(created.version).toBe(1);
      expect(created.created).toBe(true);
      expect(created.detail.agent.gitCommitSha).toMatch(/^[0-9a-f]{40}$/);
      expect(created.detail.agent.gitPath).toBe('agents/security-auditor.agent.md');

      const id = created.detail.agent.id;
      const v1Content = store.readVersion(owner, id, 1);
      expect(v1Content.frontmatter.name).toBe('security-auditor');
      expect(v1Content.body).toContain('Check auth boundaries.');
      expect(v1Content.gitCommitSha).toBe(created.detail.agent.gitCommitSha);

      const noop = store.addVersion(owner, id, { baseVersion: 1, agentMd: sampleMd('security-auditor') });
      expect(noop.created).toBe(false);
      expect(noop.version).toBe(1);

      const updated = store.addVersion(owner, id, {
        baseVersion: 1,
        agentMd: sampleMd('security-auditor', 'Check auth boundaries and neutralizer.'),
        note: 'Add neutralizer rule',
      });
      expect(updated.created).toBe(true);
      expect(updated.version).toBe(2);
      expect(updated.detail.versions).toHaveLength(2);
      expect(updated.detail.agent.gitCommitSha).not.toBe(created.detail.agent.gitCommitSha);

      try {
        store.addVersion(owner, id, { baseVersion: 1, agentMd: sampleMd('security-auditor', 'Stale') });
        expect.unreachable();
      } catch (e) {
        expect((e as ApiFailure).code).toBe('AGENT_CHANGED');
      }

      try {
        store.addVersion(owner, id, { baseVersion: 2, agentMd: sampleMd('other-name') });
        expect.unreachable();
      } catch (e) {
        expect((e as ApiFailure).code).toBe('INVALID_AGENT');
      }

      const reviewer = store.list(owner).items.find((item) => item.name === 'reviewer')!;
      const duplicated = store.duplicate(owner, reviewer.id, 'strict-reviewer');
      expect(duplicated.detail.agent.origin).toBe('owner');
      expect(duplicated.detail.agent.sourceAgent).toBe('reviewer');
      expect(duplicated.detail.agent.phase).toBe('review');
      expect(duplicated.detail.agent.model).toBeNull();

      const page1 = store.list(owner, { limit: 3 });
      expect(page1.items.map((i) => i.name)).toEqual(['planner', 'implementer', 'reviewer']);
      expect(page1.nextCursor).not.toBeNull();
      const page2 = store.list(owner, { limit: 10, cursor: page1.nextCursor! });
      expect(page2.items.map((i) => i.name)).toEqual(['merger', 'security-auditor', 'strict-reviewer']);
      expect(page2.nextCursor).toBeNull();

      try {
        store.create(owner, { agentMd: sampleMd('security-auditor') });
        expect.unreachable();
      } catch (e) {
        const failure = e as ApiFailure;
        expect(failure.code).toBe('AGENT_NAME_TAKEN');
        expect(failure.existingId).toBe(id);
      }

      store.remove(owner, id);
      try { store.detail(owner, id); expect.unreachable(); } catch (e) { expect((e as ApiFailure).code).toBe('NOT_FOUND'); }
      try { store.readVersion(owner, id, 1); expect.unreachable(); } catch (e) { expect((e as ApiFailure).code).toBe('NOT_FOUND'); }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads the skills and tools of a page together, in order and from the latest version', () => {
    let statements = 0;
    const db = setupDb(() => { statements += 1; });
    try {
      const store = makeStore(db);
      const md = (name: string, skills: string[], tools: string[]) =>
        serializeAgentMd({ name, description: 'd', phase: 'general', model: null, skills, tools, body: 'b' });
      const statementsForList = () => {
        const before = statements;
        store.list(owner, { limit: 50 });
        return statements - before;
      };
      const add = (name: string) => {
        const { id } = store.create(owner, { agentMd: md(name, ['old'], ['old']) }).detail.agent;
        return store.addVersion(owner, id, { baseVersion: 1, agentMd: md(name, ['zeta', `skill-${name}`, 'alpha'], ['view', 'grep']) }).detail.agent;
      };
      const first = add('agent-00');
      expect(first).toMatchObject({ skills: ['zeta', 'skill-agent-00', 'alpha'], tools: ['view', 'grep'] });
      const forOne = statementsForList();
      const all = [first, ...Array.from({ length: 29 }, (_, index) => add(`agent-${String(index + 1).padStart(2, '0')}`))];
      expect(statementsForList()).toBe(forOne);
      expect(store.list(owner, { limit: 50 }).items).toEqual(all);
      expect(all.map(({ id }) => store.detail(owner, id).agent)).toEqual(all);
    } finally {
      db.close();
    }
  });

  it('rejects reserved built-in names before seeding, invalid duplicates, and warns if an owner holds a built-in name', () => {
    const db = setupDb();
    const exporter = new InMemoryLogRecordExporter();
    logs.disable();
    logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));
    try {
      const store = makeStore(db);
      try {
        store.create(owner, { agentMd: sampleMd('planner') });
        expect.unreachable();
      } catch (e) {
        expect((e as ApiFailure).code).toBe('AGENT_NAME_TAKEN');
      }
      const created = store.create(owner, { agentMd: sampleMd('custom-one') });
      expect(created.detail.agent.gitCommitSha).toBeNull();
      const updated = store.addVersion(owner, created.detail.agent.id, {
        baseVersion: 1,
        agentMd: sampleMd('custom-one', 'Updated without git mirror.'),
      });
      expect(updated.version).toBe(2);
      expect(updated.detail.agent.gitCommitSha).toBeNull();
      try {
        store.create(owner, { agentMd: 'not valid frontmatter' });
        expect.unreachable();
      } catch (e) {
        expect((e as ApiFailure).code).toBe('INVALID_AGENT');
      }
      try {
        store.duplicate(owner, created.detail.agent.id, 'Bad Name');
        expect.unreachable();
      } catch (e) {
        expect((e as ApiFailure).code).toBe('INVALID_AGENT');
      }

      db.prepare("INSERT INTO agents (id, name, origin, source_agent, created_at) VALUES ('o1', 'planner', 'owner', NULL, 1)").run();
      db.prepare(`INSERT INTO agent_versions (agent_id, version, content_hash, description, phase, model, agent_md,
         hidden_characters, author, source_release, note, git_branch, git_path, git_commit_sha, created_at)
        VALUES ('o1', 1, '${'a'.repeat(64)}', 'Custom', 'planning', NULL, '---\nname: planner\ndescription: Custom\n---\n',
        0, 'owner', NULL, NULL, 'software-factory/agents', 'agents/planner.agent.md', NULL, 1)`).run();
      store.seedBuiltIns(builtInAgents, 'rel-1');
      expect(exporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
        severityText: 'WARN',
        body: 'BUILT_IN_AGENT_NAME_IN_USE',
        attributes: expect.objectContaining({ 'capability.kind': 'agent', 'capability.action': 'seed' }),
      }));
    } finally {
      logs.disable();
      db.close();
    }
  });
});
