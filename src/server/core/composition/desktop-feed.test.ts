import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { desktopMessage } from '../../../shared/core/desktop.js';
import { createRegistry } from '../../slices/identity/github-hosts.js';
import { createBrainstormStore } from '../../slices/issues/brainstorming/store.js';
import type { WaitingDiscussion } from '../../slices/issues/types.js';
import { createJobStore } from '../../slices/jobs/store/store.js';
import type { EndedJobRun, WaitingJob } from '../../slices/jobs/types.js';
import { planOf } from '../../slices/runs/fake-ports.test-helper.js';
import { createRunStore } from '../../slices/runs/store/store.js';
import type { RunDesktopReads } from '../../slices/runs/types.js';
import { isPortalPath } from '../http/navigation.js';
import { openMigratedFileTestDb } from '../persistence/test-db.test-helper.js';
import { sha256Hex } from '../security/digest.js';
import { createDesktopFeed, plainText } from './desktop-feed.js';
import { openManagementRuntime } from './management-runtime.js';

type FeedDeps = Parameters<typeof createDesktopFeed>[0];
type ActiveRun = ReturnType<RunDesktopReads['active']>[number];
type EndedRun = NonNullable<ReturnType<RunDesktopReads['ended']>>;

const owner = { id: 'owner' };
const signedOut = { signedIn: false, waiting: [], waitingTotal: 0, inProgress: 0, localSessions: 2 };
const at = (time: string) => `2026-12-24T${time}.000Z`;
const plan = { id: 'plan', decision: true, label: 'Plan approval', since: at('09:00:00') };
const runOf = (runId: string, workItemKey: string, title: string) => ({ runId, connectionId: 'c1', workItemKey, title });
const jobOf = (patch: Partial<WaitingJob> = {}): WaitingJob => ({
  connectionId: 'c1', jobId: 'daily', name: 'Daily groomer', drafts: 2, runNumber: 4, since: at('10:00:00'), ...patch,
});
const jobRunOf = (patch: Partial<EndedJobRun> = {}): EndedJobRun => ({
  connectionId: 'c1', jobId: 'daily', name: 'Daily groomer', runKey: 'sched-20261224T1159Z', outcome: 'finished',
  endedAt: at('12:00:02'), ...patch,
});
const discussionOf = (patch: Partial<WaitingDiscussion> = {}): WaitingDiscussion => ({
  id: 'b1', connectionId: 'c1', title: 'Offline mode', state: 'paused', since: at('08:00:00'), ...patch,
});

let signedIn: boolean;
let time: string;
let active: Map<string, ActiveRun>;
let over: Map<string, EndedRun>;
/** The IDs of all runs, in the order they came into the table. */
let runs: string[];
let jobs: WaitingJob[];
let jobRuns: EndedJobRun[];
let discussions: WaitingDiscussion[];
let feed: ReturnType<typeof open>;

/** Opens a feed over the data above. Each answer goes through the contract, as it does on its way to the app. */
function open(patch: Partial<FeedDeps> = {}) {
  const { status, ended, isSignedIn } = createDesktopFeed({
    owner: () => owner,
    signedIn: () => signedIn,
    repositories: () => [{ id: 'c1', name: 'acme/web-portal' }],
    access: () => 'valid',
    runs: {
      active: () => [...active.values()], ended: (runId) => over.get(runId) ?? null, localSessions: () => 1,
      known: () => runs.length, addedSince: (_owner, known) => runs.slice(known),
    },
    jobs: {
      waiting: () => jobs, endedSince: (_owner, iso) => jobRuns.filter(({ endedAt }) => endedAt >= iso), localSessions: () => 1,
    },
    discussions: { waiting: () => discussions, localSessions: () => 0 },
    now: () => Date.parse(time),
    ...patch,
  });
  return {
    isSignedIn,
    status: () => desktopMessage('pipe', 'status', status()).data,
    ended: () => ended().map((ending) => desktopMessage('pipe', 'ended', ending).data),
  };
}
const waitingIds = () => feed.status().waiting.map(({ id }) => id);
const endedIds = () => feed.ended().map(({ id }) => id);

// A run waits for the owner and another is at work. A job has drafts, and a discussion has stopped.
beforeEach(() => {
  signedIn = true;
  time = at('12:00:00');
  active = new Map([
    ['r1', { ...runOf('r1', '214', 'Fix login timeout'), pending: plan }],
    ['r2', { ...runOf('r2', '198', 'Add CSV export'), pending: null }],
  ]);
  over = new Map([['r2', { ...runOf('r2', '198', 'Add CSV export'), outcome: 'failed', endedAt: at('12:00:03') }]]);
  runs = ['r1', 'r2'];
  jobs = [jobOf()];
  jobRuns = [];
  discussions = [discussionOf()];
  feed = open();
});

it('puts decisions first, then the oldest, in the words of the portal', () => {
  expect(feed.status()).toEqual({
    signedIn: true, waitingTotal: 3, inProgress: 1, localSessions: 2,
    waiting: [
      { id: 'run:r1:plan', kind: 'run', decision: true, label: 'Plan approval', title: 'Fix login timeout',
        place: 'acme/web-portal #214', href: '/runs/r1#pending-plan', listHref: '/overview?repo=*' },
      { id: 'job:c1:daily:4', kind: 'job', decision: true, label: '2 drafts to publish', title: 'Daily groomer',
        place: 'acme/web-portal', href: '/jobs?job=c1%3Adaily', listHref: '/jobs' },
      { id: 'discussion:b1:paused', kind: 'discussion', decision: false, label: 'Discussion paused', title: 'Offline mode',
        place: 'acme/web-portal', href: '/issues/brainstorming/b1', listHref: '/issues/brainstorming?repo=*' },
    ],
  });
});

it('says what each job and discussion needs', () => {
  jobs = [jobOf({ drafts: 1 }), jobOf({ jobId: 'weekly', drafts: 12 })];
  discussions = (['uncertain', 'paused', 'ready'] as const).map((state) => discussionOf({ id: state, state }));
  expect(Object.fromEntries(feed.status().waiting.map(({ id, label, decision }) => [id, [label, decision]]))).toEqual({
    'run:r1:plan': ['Plan approval', true],
    'job:c1:daily:4': ['1 draft to publish', true],
    'job:c1:weekly:4': ['12 drafts to publish', true],
    'discussion:ready:ready': ['Discussion ready', true],
    'discussion:paused:paused': ['Discussion paused', false],
    'discussion:uncertain:uncertain': ['Check creation', false],
  });
});

it('keeps its order when times are equal, however the reads answer', () => {
  jobs = ['b', 'c', 'a'].map((jobId) => jobOf({ jobId, since: plan.since }));
  const expected = ['job:c1:a:4', 'job:c1:b:4', 'job:c1:c:4', 'run:r1:plan', 'discussion:b1:paused'];
  expect(waitingIds()).toEqual(expected);
  jobs.reverse();
  expect(waitingIds()).toEqual(expected);
});

it('sends 20 items and the real total', () => {
  // With the run and the discussion that makes 25. The job that has waited longest comes last here.
  jobs = Array.from({ length: 23 }, (_, minute) => jobOf({ jobId: `job-${minute}`, since: at(`10:${minute + 10}:00`) })).reverse();
  expect(feed.status().waitingTotal).toBe(25);
  expect(waitingIds()).toEqual(['run:r1:plan', ...Array.from({ length: 19 }, (_, minute) => `job:c1:job-${minute}:4`)]);
});

it("doesn't take a job for new once the drafts of its newest run are settled", () => {
  jobs = [jobOf({ drafts: 3, runNumber: 5 }), jobOf({ jobId: 'weekly', runNumber: 2, since: at('11:00:00') })];
  expect(waitingIds()).toEqual(expect.arrayContaining(['job:c1:daily:5', 'job:c1:weekly:2']));
  jobs[0] = jobOf({ drafts: 1, runNumber: 4 });
  expect(waitingIds()).toEqual(expect.arrayContaining(['job:c1:daily:5', 'job:c1:weekly:2']));
  jobs[0] = jobOf({ drafts: 2, runNumber: 6 });
  expect(waitingIds()).toContain('job:c1:daily:6');
});

it('tells nothing about the work when signed out, but still counts local sessions', () => {
  signedIn = false;
  expect(feed.status()).toEqual(signedOut);
  expect(feed.ended()).toEqual([]);
  feed = open({ owner: () => null, signedIn: () => { throw new Error('There is nobody to ask about.'); } });
  expect(feed.status()).toMatchObject({ signedIn: false, localSessions: 2 });
});

it('knows who is signed in even if it cannot count sessions', () => {
  const broken = () => { throw new Error('The database is busy.'); };
  feed = open({ jobs: { waiting: broken, endedSince: broken, localSessions: broken } });
  expect(() => feed.status()).toThrow('busy');
  expect(feed.isSignedIn()).toBe(true);
  signedIn = false;
  expect(feed.isSignedIn()).toBe(false);
});

it('adds up the local sessions of all three, and does without runs', () => {
  const patch: Partial<FeedDeps> = {
    runs: { active: () => [], known: () => 0, addedSince: () => [], ended: () => null, localSessions: () => 1 },
    jobs: { waiting: () => [], endedSince: () => [], localSessions: () => 2 },
    discussions: { waiting: () => [], localSessions: () => 4 },
  };
  expect(open(patch).status().localSessions).toBe(7);
  const withoutRuns = open({ ...patch, runs: undefined });
  expect(withoutRuns.status()).toEqual({ signedIn: true, waiting: [], waitingTotal: 0, inProgress: 0, localSessions: 6 });
  expect([withoutRuns.ended(), withoutRuns.ended()]).toEqual([[], []]);
});

it('leaves out jobs in a repository the owner is denied, and asks once for each repository', () => {
  const access = vi.fn((id: string) => id === 'c2' ? 'denied' as const : 'unverified' as const);
  feed = open({ access });
  feed.ended();
  jobs = [jobOf(), jobOf({ connectionId: 'c2' }), jobOf({ jobId: 'weekly' }), jobOf({ connectionId: 'c2', jobId: 'weekly' })];
  expect(feed.status().waitingTotal).toBe(4);
  expect(waitingIds()).toEqual(['run:r1:plan', 'job:c1:daily:4', 'job:c1:weekly:4', 'discussion:b1:paused']);
  jobRuns = [jobRunOf({ connectionId: 'c2' }), jobRunOf()];
  access.mockClear();
  expect(endedIds()).toEqual(['job:c1:daily:sched-20261224T1159Z']);
  feed.status();
  expect(access.mock.calls).toEqual([['c2', owner], ['c1', owner], ['c1', owner], ['c2', owner]]);
});

it('reports each ending once', () => {
  expect(feed.ended()).toEqual([]); // the first call only takes stock
  active.delete('r2');
  expect(feed.ended()).toEqual([{ id: 'run:r2', kind: 'run', outcome: 'failed', label: 'Run failed',
    title: 'Add CSV export', place: 'acme/web-portal #198', href: '/runs/r2' }]);
  expect(feed.ended()).toEqual([]);
});

it('reports runs and jobs in the order they ended, also when jobs share a time slot', () => {
  feed.ended();
  active.delete('r1');
  active.delete('r2');
  over.set('r1', { ...runOf('r1', '214', 'Fix login timeout'), outcome: 'finished', endedAt: at('12:00:01') });
  jobRuns = [jobRunOf(), jobRunOf({ jobId: 'weekly', name: 'Weekly report', outcome: 'failed', endedAt: at('12:00:04') })];
  const daily = { kind: 'job', place: 'acme/web-portal', href: '/jobs?job=c1%3Adaily' };
  expect(feed.ended()).toEqual([
    { id: 'run:r1', kind: 'run', outcome: 'finished', label: 'Run merged', title: 'Fix login timeout',
      place: 'acme/web-portal #214', href: '/runs/r1' },
    { ...daily, id: 'job:c1:daily:sched-20261224T1159Z', outcome: 'finished', label: 'Job finished', title: 'Daily groomer' },
    expect.objectContaining({ id: 'run:r2' }),
    { ...daily, id: 'job:c1:weekly:sched-20261224T1159Z', outcome: 'failed', label: 'Job failed', title: 'Weekly report',
      href: '/jobs?job=c1%3Aweekly' },
  ]);
  expect(feed.ended()).toEqual([]);
});

it('takes stock of what ended before the first call too', () => {
  active.delete('r2');
  jobRuns = [jobRunOf()];
  expect([feed.ended(), feed.ended()]).toEqual([[], []]);
});

it('reports a job once, even if a sync drops its run and another brings it back', () => {
  feed.ended();
  jobRuns = [jobRunOf()];
  expect(endedIds()).toEqual(['job:c1:daily:sched-20261224T1159Z']);
  jobRuns = [];
  expect(feed.ended()).toEqual([]);
  jobRuns = [jobRunOf()];
  expect(feed.ended()).toEqual([]);
});

it('reports only the newest success and failure of each job when a sync brings many of its runs', () => {
  feed.ended();
  // Another computer did these while this one was asleep.
  time = at('15:00:00');
  const runAt = (hour: number, patch: Partial<EndedJobRun> = {}) =>
    jobRunOf({ runKey: `at-${hour}`, endedAt: at(`${hour}:01:00`), ...patch });
  jobRuns = [
    runAt(12, { outcome: 'failed' }), runAt(12, { jobId: 'weekly' }), runAt(13), runAt(14, { outcome: 'failed' }), runAt(15),
  ].toSorted((a, b) => a.endedAt < b.endedAt ? -1 : 1);
  expect(endedIds()).toEqual(['job:c1:weekly:at-12', 'job:c1:daily:at-14', 'job:c1:daily:at-15']);
  expect(feed.ended()).toEqual([]);
});

it.each([
  ['ended', []], ['status', signedOut],
] as const)('never brings up what ended while the owner was signed out, if %s() notices that', (read, answer) => {
  feed.ended();
  signedIn = false;
  time = at('12:00:05');
  expect(feed[read]()).toEqual(answer);
  active.delete('r2');
  jobRuns = [jobRunOf({ endedAt: at('12:00:07') })];
  signedIn = true;
  time = at('12:00:10');
  expect(feed.ended()).toEqual([]);
  // A result can reach the table late, when GitHub is slow to take it.
  jobRuns.push(jobRunOf({ jobId: 'late', endedAt: at('12:00:04') }));
  expect(feed.ended()).toEqual([]);

  active.delete('r1');
  over.set('r1', { ...runOf('r1', '214', 'Fix login timeout'), outcome: 'finished', endedAt: at('12:00:11') });
  jobRuns.push(jobRunOf({ jobId: 'next', endedAt: at('12:00:12') }));
  expect(endedIds()).toEqual(['run:r1', 'job:c1:next:sched-20261224T1159Z']);
});

it('reports a run that begins and fails between two calls, and only once', () => {
  feed.ended();
  runs.push('r3');
  over.set('r3', { ...runOf('r3', '221', 'Rename the settings'), outcome: 'failed', endedAt: at('12:00:03') });
  time = at('12:00:05');
  expect(endedIds()).toEqual(['run:r3']);
  // This one ends later.
  runs.push('r4');
  active.set('r4', { ...runOf('r4', '222', 'Sort the list'), pending: null });
  expect(feed.ended()).toEqual([]);
  time = at('12:00:10');
  active.delete('r4');
  over.set('r4', { ...runOf('r4', '222', 'Sort the list'), outcome: 'finished', endedAt: at('12:00:09') });
  expect(endedIds()).toEqual(['run:r4']);
  expect(feed.ended()).toEqual([]);
});

it('reports a run of another computer that comes once it is over, unless that is old news', () => {
  feed.ended();
  // There was no network for three hours.
  time = at('15:00:00');
  runs.push('r3', 'r4');
  over.set('r3', { ...runOf('r3', '221', 'Rename the settings'), outcome: 'failed', endedAt: at('14:10:00') });
  over.set('r4', { ...runOf('r4', '222', 'Sort the list'), outcome: 'failed', endedAt: at('09:30:00') });
  expect(endedIds()).toEqual(['run:r3']);
  expect(feed.ended()).toEqual([]);
});

it('looks back a week for jobs that ended, however long the app runs', () => {
  const asked: string[] = [];
  const read = { waiting: () => jobs, localSessions: () => 0 };
  feed = open({ jobs: { ...read, endedSince: (_owner, iso) => { asked.push(iso); return jobRuns.filter(({ endedAt }) => endedAt >= iso); } } });
  feed.ended();
  time = '2027-01-04T12:00:00.000Z';
  // Its branch couldn't be reached over the holidays.
  jobRuns = [jobRunOf({ jobId: 'late', endedAt: '2026-12-29T12:00:00.000Z' })];
  expect(endedIds()).toEqual(['job:c1:late:sched-20261224T1159Z']);
  expect(feed.ended()).toEqual([]);
  expect(asked).toEqual([at('12:00:00'), '2026-12-28T12:00:00.000Z', '2026-12-28T12:00:00.000Z']);
});

it('reports no run twice when the clock is set back, but still those that come', () => {
  const fail = (runId: string, minute: string) => {
    runs.push(runId);
    over.set(runId, { ...runOf(runId, '221', 'Rename the settings'), outcome: 'failed', endedAt: at(`${minute}:03`) });
  };
  feed.ended();
  fail('r3', '12:00');
  time = at('12:00:05');
  expect(endedIds()).toEqual(['run:r3']);
  for (time of [at('12:00:10'), at('11:00:00'), at('11:00:05')]) expect(feed.ended()).toEqual([]);
  fail('r4', '11:01');
  time = at('11:01:05');
  expect(endedIds()).toEqual(['run:r4']);
});

it('reports a job that ends after the clock was set back', () => {
  feed.ended();
  time = at('11:00:00');
  expect(feed.ended()).toEqual([]);
  jobRuns = [jobRunOf({ endedAt: at('11:00:03') })];
  time = at('11:00:05');
  expect(endedIds()).toEqual(['job:c1:daily:sched-20261224T1159Z']);
});

it("doesn't take it for an ending when a run's repository is denied for a while", () => {
  const [run, ending] = [active.get('r2')!, over.get('r2')!];
  feed.ended();
  active.delete('r2');
  over.delete('r2');
  expect(feed.ended()).toEqual([]);
  active.set('r2', run);
  expect(feed.ended()).toEqual([]);
  active.delete('r2');
  over.set('r2', ending);
  expect(endedIds()).toEqual(['run:r2']);
});

it('reports an ending with the next call if a read fails', () => {
  const repositories = vi.fn(() => [{ id: 'c1', name: 'acme/web-portal' }]);
  feed = open({ repositories });
  feed.ended();
  active.delete('r2');
  jobRuns = [jobRunOf()];
  repositories.mockImplementationOnce(() => { throw new Error('The database is busy.'); });
  expect(() => feed.ended()).toThrow('busy');
  expect(endedIds()).toEqual(['job:c1:daily:sched-20261224T1159Z', 'run:r2']);
});

it("reads nothing when it's created, and no repositories until something needs a name", () => {
  const unused = () => { throw new Error('Nothing asked for this.'); };
  const quiet = { active: () => [], known: () => 0, addedSince: () => [], ended: () => null, localSessions: () => 0 };
  expect(() => createDesktopFeed({
    owner: unused, signedIn: unused, repositories: unused, access: unused,
    runs: { active: unused, known: unused, addedSince: unused, ended: unused, localSessions: unused },
    jobs: { waiting: unused, endedSince: unused, localSessions: unused }, discussions: { waiting: unused, localSessions: unused },
  })).not.toThrow();
  jobs = [];
  discussions = [];
  feed = open({ repositories: unused, access: unused, runs: quiet });
  expect(feed.status()).toMatchObject({ signedIn: true, waitingTotal: 0 });
  expect([feed.ended(), feed.ended()]).toEqual([[], []]);
});

it('cleans and cuts every text that a stranger can write', () => {
  const text = `\u202E${'🎉'.repeat(130)}\ud83c`;
  active = new Map([['r1', { ...runOf('r1', '214', text), pending: { ...plan, label: `Question\r\n${'x'.repeat(100)}` } }]]);
  jobs = [jobOf({ name: text })];
  discussions = [discussionOf({ title: text, connectionId: 'gone' })];
  feed = open({ repositories: () => [{ id: 'c1', name: `acme/\u2066${'x'.repeat(300)}` }] });
  const title = `${'🎉'.repeat(119)}…`;
  const place = `acme/${'x'.repeat(194)}…`;
  expect(feed.status().waiting).toMatchObject([
    { title, place, label: `Question ${'x'.repeat(70)}…` }, { title, place }, { title, place: 'Repository unavailable' },
  ]);
});

it.each([
  ['an ID that is too long', 'x'.repeat(320)],
  ['an address that is too long', '🎉'.repeat(100)],
  ['half an emoji in its ID', 'daily-\ud83c'],
])('leaves out only what has %s', (_name, id) => {
  feed.ended();
  const expected = waitingIds();
  active.set(id, { ...runOf(id, '7', 'Odd'), pending: plan });
  active.set('r3', { ...runOf('r3', '8', 'Odd'), pending: { ...plan, id: id.repeat(4) } });
  jobs.push(jobOf({ jobId: id }));
  discussions.push(discussionOf({ id }));
  expect(waitingIds()).toEqual(expected);
  expect(feed.status()).toMatchObject({ waitingTotal: 3, inProgress: 1 });

  feed.ended();
  active.delete(id);
  over.set(id, { ...runOf(id, '7', 'Odd'), outcome: 'failed', endedAt: at('12:00:01') });
  jobRuns = [jobRunOf({ jobId: id }), jobRunOf()];
  expect(endedIds()).toEqual(['job:c1:daily:sched-20261224T1159Z']);
  expect(feed.ended()).toEqual([]);
});

it.each([
  ['Fix\u202Egnp.exe\u202C', 'Fixgnp.exe'], ['a\r\nb\tc', 'a b c'], ['   ', 'Untitled'], ['Party \ud83c', 'Party \ufffd'],
  ['👩‍💻'.repeat(60), `${Array.from('👩‍💻'.repeat(60)).slice(0, 119).join('')}…`],
])('cleans %j', (title, shown) => { expect(plainText(title, 120)).toBe(shown); });

it('takes out every kind of control character and direction mark, and cuts only what is too long', () => {
  expect(plainText('\u0000a\u001b[31m\u0085b\u2028c\u007f', 120)).toBe('a [31m b c');
  expect(plainText('a \u200f b\u2069', 120)).toBe('a b');
  expect(plainText('\u202e\u2066', 120)).toBe('Untitled');
  expect(plainText('x'.repeat(120), 120)).toBe('x'.repeat(120));
  expect(plainText('x'.repeat(121), 120)).toBe(`${'x'.repeat(119)}…`);
});

/**
 * A factory with its owner signed in, acme/web-portal and acme/private on GitHub, and the Classic Git repository notes.
 * The owner is denied acme/private.
 */
function factory() {
  const root = mkdtempSync(join(tmpdir(), 'factory-desktop-feed-'));
  const db = openMigratedFileTestDb(join(root, 'factory.sqlite'));
  const registry = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'factory-client' }]);
  const portal = registry.registration('github.com', 'portal').binding;
  const sha = 'a'.repeat(40);
  db.prepare("INSERT INTO management_owner VALUES (1,'github','github.com','42',?)").run(portal);
  db.exec(`
    INSERT INTO users VALUES ('owner');
    INSERT INTO identities (id,user_id,provider,issuer,subject)
      VALUES ('identity','owner','github','portal:github.com','42'), ('actor','owner','github','github.com','42');
  `);
  const management = openManagementRuntime(db, root, { publicOrigin: 'https://factory.example', githubClientId: 'factory-client' });
  onTestFinished(async () => {
    await management.close();
    db.close();
    rmSync(root, { recursive: true });
  });
  db.exec(`
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url,name) VALUES
      ('r1','github','github.com','7','91','https://github.com/acme/web-portal','web-portal'),
      ('r2','local_git','local','notes-id','notes-id','','notes'),
      ('r3','github','github.com','7','92','https://github.com/acme/private','private');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at)
      VALUES ('c1','r1','owner','actor',1), ('c2','r2','owner','actor',1), ('c3','r3','owner','actor',1);
    INSERT INTO local_git_bindings VALUES ('c2','owner',1,'notes-id','/notes','/notes/.git','1:1',0,'main','software-factory-artifacts-me','${sha}');
    INSERT INTO artifact_branches (connection_id,user_id,host,owner_alias,branch_name,state,last_factory_commit_sha,observed_head_sha,
      created_at,updated_at) VALUES ('c2','owner','local','me','software-factory-artifacts-me','ready','${sha}','${sha}',1,1);
  `);
  const grant = db.prepare(`INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
    VALUES (?,'owner',?,'github.com',?,?,?)`);
  grant.run('portal', 'identity', 'portal', portal, 'portal-ref');
  grant.run('repository', 'actor', 'repository', registry.registration('github.com', 'repository').binding, 'repository-ref');
  const access = db.prepare(`INSERT INTO connection_access (connection_id,repo_id,user_id,identity_id,grant_id,generation,
    access_verified_at,denied_at) VALUES (?,?,'owner','actor','repository',1,?,?)`);
  access.run('c1', 'r1', Date.now(), null);
  access.run('c3', 'r3', Date.now(), Date.now());
  db.prepare("INSERT INTO portal_sessions VALUES (?,'csrf','owner','identity','github.com',?,?)")
    .run(sha256Hex('session'), portal, Date.now() + 300_000);
  return { db, management, sha };
}

it('gathers from a real factory, with links that the portal has a page for', async () => {
  const { db, management, sha } = factory();
  let clock = Date.parse(at('09:00:00'));
  const now = () => clock += 1_000;
  const runs = createRunStore(db, now);
  const model = { model: 'gpt-5', reasoningEffort: null };
  const start = (issue: number, connectionId: string, repoId: string, title: string) => runs.createRun({
    requesterId: 'owner', connectionId, repoId, identityId: 'actor', connectionGeneration: 1, copilotAccountId: 'copilot',
    repoOwner: 'acme', repoName: 'web-portal', providerRepoId: '91', defaultBranch: 'main', requesterLogin: 'me',
    requesterGithubId: '42', workItemKey: String(issue), parentIssueNumber: issue, title,
    issueUrl: `https://github.com/acme/web-portal/issues/${issue}`, workMode: 'factory_managed',
    planner: model, implementer: model, reviewer: { ...model, sameFamily: true }, merger: model,
  });
  const planned = start(214, 'c1', 'r1', 'Fix login timeout');
  runs.appendRevision(planned, planOf({
    summary: 'Wait longer.', pieces: [{ id: 'p1', title: 'Wait', scope: 'login', acceptanceChecks: [], dependsOn: [] }],
  }));
  runs.transition(planned, ['planning'], 'awaiting_approval');
  const stuck = start(7, 'c2', 'r2', 'Sort the notes');
  runs.block(stuck, 'needs_attention', 'PLANNING_FAILED');
  start(198, 'c1', 'r1', 'Add CSV export');

  const store = createJobStore(db, now);
  const contract = { targetBranch: 'main', model: 'gpt-5', reasoningEffort: 'medium', runtime: 'factory_managed', outputPolicy: 'draft_issues' } as const;
  for (const connectionId of ['c1', 'c3']) {
    store.upsertJobRecord(connectionId, 'owner', sha, {
      schemaVersion: 1, kind: 'software-factory-job', id: 'daily', name: 'Daily groomer', description: '', status: 'active',
      currentVersion: 1, createdAt: at('07:00:00'), updatedAt: at('07:00:00'), deletedAt: null,
      contract: { ...contract, cron: '0 9 * * *', timezone: 'UTC', skills: [], mcpServers: [] },
    });
    store.upsertJobRun(connectionId, sha, {
      schemaVersion: 1, kind: 'software-factory-job-run', jobId: 'daily', runKey: 'sched-20261224T1000Z', runNumber: 4, trigger: 'schedule',
      scheduledSlot: at('10:00:00'), version: 1, claimedByInstanceId: store.instanceId(), leaseExpiresAt: at('10:45:00'),
      startedAt: at('10:00:00'), finishedAt: at('10:01:00'), durationSec: 60, runtime: contract.runtime, model: contract.model,
      reasoningEffort: contract.reasoningEffort, outputPolicy: contract.outputPolicy, credits: null, outcome: 'needs_decision',
      summary: '', errorDetail: null, externalRef: null, inputSnapshot: null, output: null,
      drafts: [{ id: 'draft', kind: 'issue', title: 'Follow-up', summary: '', body: 'Details', labels: [], status: 'pending',
        publishedAt: null, publishedUrl: null, publishedNumber: null }],
    });
  }
  const { id: board } = createBrainstormStore(db, now).start(
    { ownerId: 'owner', connectionId: 'c1', generation: 1, provider: 'github', repositoryId: '91' },
    { requestId: 'start', accountId: 'copilot', agents: 2, seed: { prompt: 'Offline mode' }, primary: { model: 'gpt-5' } },
  );
  db.prepare("UPDATE issue_brainstorms SET state='ready'").run();

  const { desktop, portal } = management;
  if (!desktop || !portal) throw new Error('Expected a configured factory');
  const status = desktopMessage('pipe', 'status', desktop.status()).data;
  // Not five: the draft in acme/private stays out.
  expect(status).toMatchObject({ signedIn: true, waitingTotal: 4, inProgress: 1, localSessions: 0 });
  expect(status.waiting.map(({ label, title, place, href }) => ({ label, title, place, href }))).toEqual([
    { label: 'Plan approval', title: 'Fix login timeout', place: 'acme/web-portal #214', href: `/runs/${planned}#pending-plan` },
    { label: 'Discussion ready', title: 'Offline mode', place: 'acme/web-portal', href: `/issues/brainstorming/${board}` },
    { label: '1 draft to publish', title: 'Daily groomer', place: 'acme/web-portal', href: '/jobs?job=c1%3Adaily' },
    { label: 'Retry planning', title: 'Sort the notes', place: 'notes #7', href: `/runs/${stuck}#pending-retry-planning` },
  ]);
  for (const href of status.waiting.flatMap((item) => [item.href, item.listHref])) {
    expect(isPortalPath(new URL(href, 'https://factory.example').pathname), href).toBe(true);
  }

  expect(desktop.ended()).toEqual([]);
  runs.transition(planned, ['awaiting_approval'], 'failed');
  expect(desktop.ended()).toMatchObject([{ id: `run:${planned}`, label: 'Run failed', place: 'acme/web-portal #214' }]);
  await portal.slices.identity.logout(owner, 'session');
  expect(desktop.status()).toEqual({ signedIn: false, waiting: [], waitingTotal: 0, inProgress: 0, localSessions: 0 });
});
