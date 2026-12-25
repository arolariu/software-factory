import type SQLite from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import type { JobRunDraft, JobRunYamlDocument, JobYamlDocument } from '../../../shared/slices/jobs/yaml-schema.js';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import { createJobDesktopReads } from './desktop-reads.js';
import { createJobStore } from './store/store.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const owner = { id: 'u1' };
const sha = 'a'.repeat(40);
const at = (time: string) => `2026-12-10T${time}:00.000Z`;

const jobOf = (id: string, patch: Partial<JobYamlDocument>): JobYamlDocument => ({
  schemaVersion: 1, kind: 'software-factory-job', id, name: id, description: '', status: 'active', currentVersion: 1,
  createdAt: at('07:00'), updatedAt: at('07:00'), deletedAt: null,
  contract: {
    cron: '30 7 * * *', timezone: 'UTC', targetBranch: 'main', model: 'gpt-5', reasoningEffort: 'medium',
    runtime: 'factory_managed', skills: [], mcpServers: [], outputPolicy: 'draft_issues',
  },
  ...patch,
});
const runOf = (jobId: string, runNumber: number, patch: Partial<JobRunYamlDocument>): JobRunYamlDocument => ({
  schemaVersion: 1, kind: 'software-factory-job-run', jobId, runKey: `run-${runNumber}`, runNumber, trigger: 'manual',
  scheduledSlot: null, version: 1, claimedByInstanceId: 'inst-ffffffff', leaseExpiresAt: at('12:30'), startedAt: at('07:30'),
  finishedAt: at('07:31'), durationSec: 60, runtime: 'factory_managed', model: 'gpt-5', reasoningEffort: 'medium',
  outputPolicy: 'draft_issues', credits: null, outcome: 'succeeded', summary: '', errorDetail: null, externalRef: null,
  inputSnapshot: null, output: null, drafts: [],
  ...patch,
});
const draft = (status: JobRunDraft['status']): JobRunDraft => ({
  id: `draft-${status}`, kind: 'issue', title: 'Follow-up', summary: '', body: 'Details', labels: [], status,
  publishedAt: null, publishedUrl: null, publishedNumber: null,
});

/** It's noon. Our owner has connection c1, and someone else has c2. */
function fixture() {
  const db = openMigratedTestDb();
  databases.push(db);
  db.exec(`
    INSERT INTO users VALUES ('u1'), ('u2');
    INSERT INTO identities (id,user_id,provider,issuer,subject)
      VALUES ('i1','u1','github','github.com','42'), ('i2','u2','github','github.com','99');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('r1','github','github.com','1','101','https://github.com/org/repo-one'),
        ('r2','github','github.com','1','102','https://github.com/org/repo-two');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1), ('c2','r2','u2','i2',1);
  `);
  const clock = { now: Date.parse(at('12:00')) };
  const store = createJobStore(db, () => clock.now);
  const reads = createJobDesktopReads(db, () => clock.now);
  const addJob = (id: string, patch: Partial<JobYamlDocument> = {}) => store.upsertJobRecord('c1', 'u1', sha, jobOf(id, patch));
  const addRun = (jobId: string, runNumber: number, patch: Partial<JobRunYamlDocument> = {}) =>
    store.upsertJobRun('c1', sha, runOf(jobId, runNumber, patch));
  store.upsertJobRecord('c2', 'u2', sha, jobOf('theirs', {}));
  const addTheirs = (patch: Partial<JobRunYamlDocument>) => store.upsertJobRun('c2', sha, runOf('theirs', 1, patch));
  return { db, clock, store, reads, addJob, addRun, addTheirs };
}

it('counts the drafts that each job has left to publish, over all its runs', () => {
  const { reads, addJob, addRun, addTheirs } = fixture();
  addJob('daily', { name: 'Daily groomer' });
  addRun('daily', 3, { outcome: 'needs_decision', finishedAt: at('07:31'), drafts: [draft('pending'), draft('published')] });
  addRun('daily', 4, { outcome: 'needs_decision', finishedAt: at('08:31'), drafts: [draft('discarded'), draft('publishing')] });
  addRun('daily', 5, { finishedAt: at('09:31') });
  addJob('paused', { status: 'paused' });
  addRun('paused', 1, { outcome: 'needs_decision', startedAt: at('06:30'), finishedAt: null, drafts: [draft('pending')] });
  addJob('settled');
  addRun('settled', 1, { drafts: [draft('published'), draft('discarded')] });
  // This version writes no such run, but the portal shows its draft all the same.
  addJob('odd');
  addRun('odd', 1, { drafts: [draft('pending')] });
  addJob('deleted', { status: 'deleted', deletedAt: at('10:00') });
  addRun('deleted', 1, { outcome: 'needs_decision', drafts: [draft('pending')] });
  addTheirs({ outcome: 'needs_decision', drafts: [draft('pending')] });

  expect(reads.waiting(owner)).toEqual([
    { connectionId: 'c1', jobId: 'daily', name: 'Daily groomer', drafts: 2, runNumber: 4, since: at('07:31') },
    { connectionId: 'c1', jobId: 'odd', name: 'odd', drafts: 1, runNumber: 1, since: at('07:31') },
    { connectionId: 'c1', jobId: 'paused', name: 'paused', drafts: 1, runNumber: 1, since: at('06:30') },
  ]);
});

it('reports the runs that ended since a moment, oldest first, whichever computer they ran on', () => {
  const { store, reads, addJob, addRun, addTheirs } = fixture();
  const claimedByInstanceId = store.instanceId();
  addJob('daily', { name: 'Daily groomer' });
  addRun('daily', 1, { claimedByInstanceId, finishedAt: at('07:59') });
  addRun('daily', 2, { claimedByInstanceId, finishedAt: at('08:30'), outcome: 'failed' });
  addRun('daily', 3, { claimedByInstanceId, finishedAt: at('08:00') });
  addRun('daily', 4, { claimedByInstanceId, finishedAt: null, outcome: 'running' });
  addRun('daily', 5, { claimedByInstanceId, finishedAt: at('08:10'), outcome: 'needs_decision', drafts: [draft('pending')] });
  addRun('daily', 6, { claimedByInstanceId: 'inst-ffffffff', finishedAt: at('08:20'), outcome: 'failed' });
  addJob('deleted', { status: 'deleted', deletedAt: at('10:00') });
  addRun('deleted', 1, { claimedByInstanceId, finishedAt: at('08:20') });
  addTheirs({ claimedByInstanceId, finishedAt: at('08:20') });

  const job = { connectionId: 'c1', jobId: 'daily', name: 'Daily groomer' };
  const ended = [
    { ...job, runKey: 'run-3', outcome: 'finished', endedAt: at('08:00') },
    { ...job, runKey: 'run-6', outcome: 'failed', endedAt: at('08:20') },
    { ...job, runKey: 'run-2', outcome: 'failed', endedAt: at('08:30') },
  ];
  expect(reads.endedSince(owner, at('08:00'))).toEqual(ended);
  // The same moment without milliseconds, which sorts after the text in the table.
  expect(reads.endedSince(owner, '2026-12-10T08:00:00Z')).toEqual(ended);
});

it("doesn't report a run again when the owner settles its drafts", () => {
  const { store, reads, addJob, addRun } = fixture();
  addJob('daily');
  addRun('daily', 1, { claimedByInstanceId: store.instanceId(), drafts: [draft('published'), draft('discarded')] });
  expect(reads.endedSince(owner, at('07:00'))).toEqual([]);
});

it('counts the jobs at work on this computer until their claim runs out', () => {
  const { clock, store, reads, addJob, addRun } = fixture();
  const running = { claimedByInstanceId: store.instanceId(), outcome: 'running', finishedAt: null } as const;
  addJob('daily');
  addRun('daily', 1, running);
  addRun('daily', 2, { ...running, runtime: 'github_managed' });
  addRun('daily', 3, { ...running, claimedByInstanceId: 'inst-ffffffff' });
  addRun('daily', 4, { claimedByInstanceId: running.claimedByInstanceId });
  expect(reads.localSessions()).toBe(1);
  clock.now = Date.parse(at('12:30'));
  expect(reads.localSessions()).toBe(0);
});

it('stops counting a job once its result is saved, even while the branch has yet to take it', () => {
  const { store, reads, addJob, addRun } = fixture();
  const running = { claimedByInstanceId: store.instanceId(), outcome: 'running', finishedAt: null } as const;
  addJob('daily');
  addRun('daily', 1, running);
  addRun('daily', 2, running);
  expect(reads.localSessions()).toBe(2);
  store.savePendingCompletion({ connectionId: 'c1', userId: 'u1', jobId: 'daily', runKey: 'run-1', runDoc: runOf('daily', 1, {}) });
  expect(reads.localSessions()).toBe(1);
});

it('writes nothing, not even an ID for a computer that has none yet', () => {
  const { db, reads, addJob, addRun } = fixture();
  addJob('daily');
  addRun('daily', 1, { outcome: 'running', finishedAt: null });
  const changes = db.prepare<[], number>('SELECT total_changes()').pluck();
  const before = changes.get();
  expect([reads.waiting(owner), reads.endedSince(owner, at('07:00')), reads.localSessions()]).toEqual([[], [], 0]);
  expect(changes.get()).toBe(before);
});
