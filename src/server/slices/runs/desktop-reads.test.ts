import type SQLite from 'better-sqlite3';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import { createRunDesktopReads } from './desktop-reads.js';
import { planOf } from './fake-ports.test-helper.js';
import { createRunStore, type NewRun } from './store/store.js';
import type { RunState } from './types.js';

const databases: SQLite.Database[] = [];
const folders: string[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const alice = { id: 'alice' };
const plan = planOf({
  summary: 'Encode the cursor, then document large imports.',
  pieces: [
    { id: 'p1', title: 'Page cursor encoding', scope: 'import cursor', acceptanceChecks: ['tests over 10k rows'], dependsOn: [] },
    { id: 'p2', title: 'Docs for large imports', scope: 'docs', acceptanceChecks: [], dependsOn: [] },
  ],
});
const newRun = (issue: number, patch: Partial<NewRun>): NewRun => ({
  requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
  copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
  requesterLogin: 'alice', requesterGithubId: '14', workItemKey: String(issue), parentIssueNumber: issue,
  title: `Issue ${issue}`, issueUrl: `https://github.com/org/repo/issues/${issue}`, workMode: 'factory_managed',
  planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'gpt-5', reasoningEffort: null },
  reviewer: { model: 'gpt-5', reasoningEffort: null, sameFamily: true }, merger: { model: 'gpt-5', reasoningEffort: null },
  ...patch,
});

/** Alice's run on #42 waits for approval of its plan, and her run on #43 is still planning. */
function fixture() {
  const db = openMigratedTestDb();
  databases.push(db);
  db.exec(`
    INSERT INTO users VALUES ('alice'), ('bob');
    INSERT INTO identities (id,user_id,provider,issuer,subject)
      VALUES ('identity','alice','github','github.com','14'), ('bob-identity','bob','github','github.com','15');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','5','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at)
      VALUES ('conn','repo','alice','identity',1), ('bob-conn','repo','bob','bob-identity',1);
  `);
  const clock = { now: 1_000 };
  const store = createRunStore(db, () => clock.now);
  const grants = new Map<string, 'valid' | 'denied' | 'unverified'>([['conn', 'valid'], ['bob-conn', 'valid']]);
  const workspacesRoot = mkdtempSync(join(tmpdir(), 'factory-desktop-reads-'));
  folders.push(workspacesRoot);
  const reads = createRunDesktopReads({ store, workspacesRoot, access: (connectionId) => grants.get(connectionId) ?? 'denied' });
  let issue = 41;
  const create = (patch: Partial<NewRun> = {}) => store.createRun(newRun(issue += 1, patch));
  const awaitApproval = () => {
    const runId = create();
    store.appendRevision(runId, plan);
    store.transition(runId, ['planning'], 'awaiting_approval');
    return runId;
  };
  const endedRun = (state: RunState) => {
    const runId = create();
    store.transition(runId, ['planning'], state);
    return runId;
  };
  const planned = awaitApproval();
  const busy = create();
  return { db, clock, store, workspacesRoot, grants, reads, create, awaitApproval, endedRun, planned, busy };
}

it('names the first thing each active run needs, unless access is denied', () => {
  const { reads, grants, planned, busy } = fixture();
  const byKey = () => Object.fromEntries(reads.active(alice).map((run) => [run.workItemKey, run]));
  expect(byKey()).toEqual({
    42: {
      runId: planned, connectionId: 'conn', workItemKey: '42', title: 'Issue 42',
      pending: { id: 'plan', decision: true, label: 'Plan approval', since: '1970-01-01T00:00:01.000Z' },
    },
    43: { runId: busy, connectionId: 'conn', workItemKey: '43', title: 'Issue 43', pending: null },
  });
  grants.set('conn', 'unverified');
  expect(reads.active(alice)).toHaveLength(2);
  grants.set('conn', 'denied');
  expect(reads.active(alice)).toEqual([]);
});

it('puts a decision before an older action, and tells the two apart', () => {
  const { store, clock, reads, create } = fixture();
  const asking = create();
  store.createPieces(asking, plan);
  store.transition(asking, ['planning'], 'working');
  store.updatePiece(asking, 'p1', { blocker: 'implementer_failed' });
  clock.now = 2_000;
  store.updatePiece(asking, 'p2', { blocker: 'agent_waiting' });
  const stuck = create();
  store.block(stuck, 'needs_attention', 'PLANNING_FAILED');

  const pending = new Map(reads.active(alice).map((run) => [run.runId, run.pending]));
  const since = '1970-01-01T00:00:02.000Z';
  expect(pending.get(asking)).toEqual({ id: 'piece-p2-question', decision: true, label: 'Question', since });
  expect(pending.get(stuck)).toEqual({ id: 'retry-planning', decision: false, label: 'Retry planning', since });
});

it("covers only the owner's unfinished runs, including one mirrored from another computer", () => {
  const { db, reads, create, awaitApproval, endedRun, planned, busy } = fixture();
  const mirrored = awaitApproval();
  db.prepare("UPDATE runs SET sync_mode='mirrored' WHERE id=?").run(mirrored);
  endedRun('completed');
  create({ requesterId: 'bob', connectionId: 'bob-conn', identityId: 'bob-identity' });
  expect(Object.fromEntries(reads.active(alice).map((run) => [run.runId, run.pending?.label ?? null])))
    .toEqual({ [planned]: 'Plan approval', [busy]: null, [mirrored]: 'Plan approval' });
});

it("lists the owner's runs that came after the others, whenever they began and also if they're over", () => {
  const { clock, reads, create, endedRun } = fixture();
  const known = reads.known();
  clock.now = 500;
  const [failed, going] = [endedRun('failed'), create()];
  create({ requesterId: 'bob', connectionId: 'bob-conn', identityId: 'bob-identity' });
  expect(reads.addedSince(alice, known)).toEqual([failed, going]);
  expect(reads.addedSince(alice, reads.known())).toEqual([]);
});

it.each([['completed', 'finished'], ['failed', 'failed'], ['stopped', null], ['rejected', null]] as const)(
  'reports a %s run as %s', (state, outcome) => {
    const { reads, endedRun } = fixture();
    expect(reads.ended(endedRun(state))?.outcome ?? null).toBe(outcome);
  });

it('names a run that ended and says when, unless it is still going, unknown or in a repository that is denied', () => {
  const { clock, reads, grants, busy, endedRun } = fixture();
  clock.now = 2_000;
  const runId = endedRun('failed');
  const ended = {
    runId, connectionId: 'conn', workItemKey: '44', title: 'Issue 44', outcome: 'failed', endedAt: '1970-01-01T00:00:02.000Z',
  };
  expect(reads.ended(runId)).toEqual(ended);
  expect(reads.ended(busy)).toBeNull();
  expect(reads.ended('missing')).toBeNull();
  grants.set('conn', 'unverified');
  expect(reads.ended(runId)).toEqual(ended);
  grants.set('conn', 'denied');
  expect(reads.ended(runId)).toBeNull();
});

it('counts the turns that are queued or running on this computer', () => {
  const { store, reads, planned, busy } = fixture();
  expect(reads.localSessions()).toBe(0);
  const [, running] = [planned, busy].map((runId) => {
    const { id } = store.addSession({
      runId, pieceId: null, role: 'planner', workMode: 'factory_managed', model: 'gpt-5', reasoningEffort: null,
      sessionId: `planner-${runId}`, headSha: null, pendingTurnId: null,
    });
    store.addLocalTurn({ sessionRowId: id, runId, passKind: 'planner_initial', baseSha: 'a'.repeat(40) });
    return id;
  });
  store.updateLocalTurn(running!, { status: 'running' });
  expect(reads.localSessions()).toBe(2);
  store.updateLocalTurn(running!, { status: 'completed' });
  expect(reads.localSessions()).toBe(1);
});

it('finds the folder of a run on this computer, or says why there is none', () => {
  const { db, store, workspacesRoot, grants, reads, create, planned, busy } = fixture();
  const at = (runId: string) => join(workspacesRoot, runId);
  const provision = (runId: string) => {
    store.upsertWorkspace({ runId, branchName: `factory/${runId}`, workspacePath: runId, state: 'provisioning' });
    mkdirSync(at(runId));
  };
  expect(reads.workspace(alice, busy)).toEqual({ reasonCode: 'WORKSPACE_NOT_READY' });
  provision(busy);
  expect(reads.workspace(alice, busy)).toEqual({ reasonCode: 'WORKSPACE_NOT_READY' });
  store.updateWorkspace(busy, { state: 'ready' });
  expect(reads.workspace(alice, busy)).toEqual({ path: at(busy) });
  // Somebody deleted it.
  rmSync(at(busy), { recursive: true });
  expect(reads.workspace(alice, busy)).toEqual({ reasonCode: 'WORKSPACE_GONE' });

  provision(planned);
  store.updateWorkspace(planned, { state: 'cleaned' });
  expect(reads.workspace(alice, planned)).toEqual({ reasonCode: 'WORKSPACE_GONE' });
  // This one ended before it needed a folder.
  const failed = create();
  store.transition(failed, ['planning'], 'failed');
  expect(reads.workspace(alice, failed)).toEqual({ reasonCode: 'WORKSPACE_GONE' });
  db.prepare("UPDATE runs SET sync_mode='mirrored' WHERE id=?").run(planned);
  expect(reads.workspace(alice, planned)).toEqual({ reasonCode: 'WORKSPACE_ELSEWHERE' });

  expect(reads.workspace(alice, 'nope')).toBeNull();
  expect(reads.workspace({ id: 'bob' }, busy)).toBeNull();
  expect(reads.workspace(alice, create({ workMode: 'github_managed' }))).toBeNull();
  grants.set('conn', 'denied');
  expect(reads.workspace(alice, busy)).toBeNull();
});
