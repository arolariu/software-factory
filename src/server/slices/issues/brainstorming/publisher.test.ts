import { expect, it, onTestFinished, vi } from 'vitest';
import { ApiFailure } from '../../../core/http/problems.js';
import { openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { connectedFixture } from '../../repo-connectors/local-git/fixtures.test-helper.js';
import { createLocalGitStore } from '../../repo-connectors/local-git/store.js';
import { createIssueMutations, prepareIssueCandidate } from '../mutations.js';
import { createBrainstormPublisher } from './publisher.js';
import { createBrainstormStore, type BoardBinding, type BrainstormStore } from './store.js';

// The Classic Git tests start many Git processes, which is slow on Windows.
vi.setConfig({ testTimeout: 300_000 });

function consensus(store: BrainstormStore, binding: BoardBinding) {
  const { id } = store.start(binding, {
    requestId: 'open', seed: { prompt: 'Export' }, accountId: 'a', agents: 2, primary: { model: 'gpt-5' },
  });
  const key = store.beginRound(binding, id, 'context')!;
  for (const peer of [1, 2]) store.record(key, { kind: 'proposal', peer, text: 'Consider ordering' });
  for (const peer of [1, 2]) store.record(key, { kind: 'verdict', peer, verdict: 'agree', explanation: 'Reviewed' });
  store.record(key, {
    kind: 'candidate', peer: 1, summary: 'Consider ordering',
    draft: { title: 'Export', body: 'All filtered rows', labels: ['enhancement'] },
  });
  const read = () => store.read(binding, id);
  return { id, read, approve: { action: 'approve', requestId: 'publish', expectedSequence: read().sequence, version: 1 } as const };
}

function hosted() {
  const db = openMigratedTestDb();
  onTestFinished(() => { db.close(); });
  const store = createBrainstormStore(db);
  const binding = { ownerId: 'owner', connectionId: 'c', generation: 1, provider: 'github', repositoryId: '9' } as const;
  let writes = 0;
  let issue: Record<string, unknown> | undefined;
  const control = {
    lost: false, duplicate: false, refused: false, visual: false, generation: 1, partial: false, offline: false,
    runInfoUnavailable: false,
  };
  const mutations = createIssueMutations({
    identity: {
      repositoryContext: () => ({
        id: 'c', repoId: 'r', generation: control.generation, repositoryId: '9', grantId: 'g', subject: '17',
        provider: 'github', scope: 'sample', target: { host: 'github.com', scope: 'sample', name: 'app', project: null },
      }),
      readGrant: () => 'valid', readTokens: async () => ({ accessToken: 'fixture' }),
    },
    repositories: { sync: () => ({ operationId: 'sync' }) },
    artifactEffects: {
      get: () => undefined, getAttachmentBatch: () => undefined, isAttachmentBatchPublishable: () => false,
      beginAttachmentBatchPublish: () => false, revertAttachmentBatchPublish: () => undefined,
      completeAttachmentBatchPublish: () => undefined,
    },
    metadataSync: { recordCreatedWorkItem() {} },
    decorateCreatedRow(_owner, _id, row) {
      if (control.runInfoUnavailable) throw new ApiFailure('NOT_FOUND');
      return row;
    },
    fetcher: async (url, init) => {
      if (String(url).endsWith('/repos/sample/app')) {
        return control.offline ? new Response(null, { status: 503 }) : Response.json({ id: 9 });
      }
      if (init?.method === 'POST') {
        writes++;
        if (control.refused) return new Response(null, { status: 403 });
        const { title, body } = JSON.parse(String(init.body));
        issue = { number: 42, title, body, created_at: new Date().toISOString(), user: { id: 17 }, labels: [] };
        if (control.partial) issue = { ...issue, title: 'Edited externally', body: null, labels: null };
        if (control.lost) throw new Error('disconnected');
        return Response.json(issue);
      }
      return Response.json([
        { ...issue, number: 2, user: { id: 18 } }, { ...issue, number: 3, pull_request: {} },
        issue, ...(control.duplicate ? [{ ...issue, number: 43 }] : []),
      ]);
    },
  });
  const publisher = createBrainstormPublisher({
    store, publishHosted: mutations.publishBrainstorm, localItems: () => undefined,
    sync() {}, prepareCandidate: draft => control.visual ? { ...draft, body: 'Changed' } : draft,
  });
  return { ...consensus(store, binding), binding, publisher, control, store, writes: () => writes, sent: () => issue };
}

it('reserves once across tabs, reports missing approved labels and never creates a second issue', async () => {
  const f = hosted();
  const first = f.publisher.approve(f.binding, f.id, f.approve);
  const replay = f.publisher.approve(f.binding, f.id, f.approve);
  await expect(f.publisher.approve(f.binding, f.id, { ...f.approve, requestId: 'other' })).rejects.toThrow('BRAINSTORM_CHANGED');
  expect(await first).toEqual(await replay);
  expect(f.writes()).toBe(1);
  expect(f.read().publication).toMatchObject({ key: '42', missingLabels: ['enhancement'], unverified: [] });
  expect(f.sent()?.['body']).toMatch(/^All filtered rows\n\n<!-- software-factory:brainstorm:[a-f0-9-]+ -->$/);
  expect(f.store.prunePublished(Date.now() + 1)).toBe(1);
  expect(f.read()).toMatchObject({ current: null, posts: [], publication: { key: '42' } });
  expect(() => f.store.seed(f.binding, f.id)).toThrow('BRAINSTORM_CHANGED');
  await f.publisher.approve(f.binding, f.id, f.approve);
  expect(f.writes()).toBe(1);
});

it('requires fresh approval after a refusal and confirms a changed issue without inventing missing labels', async () => {
  const f = hosted();
  f.control.refused = true;
  await f.publisher.approve(f.binding, f.id, f.approve);
  expect(f.read()).toMatchObject({ state: 'ready', problem: 'ACCESS_DENIED', publication: null });
  f.control.refused = false;
  await f.publisher.approve(f.binding, f.id, f.approve);
  expect(f.writes()).toBe(1);
  f.control.partial = true;
  await f.publisher.approve(f.binding, f.id, { ...f.approve, requestId: 'retry', expectedSequence: f.read().sequence });
  expect(f.read()).toMatchObject({
    state: 'published', publication: { key: '42', missingLabels: [], unverified: ['title', 'body', 'labels'] },
  });
  expect(f.writes()).toBe(2);
});

it('leaves an undispatched GitHub creation ready if the repository preflight fails', async () => {
  const f = hosted();
  f.control.offline = true;
  await f.publisher.approve(f.binding, f.id, f.approve);
  expect(f.read()).toMatchObject({ state: 'ready', problem: 'PROVIDER_ERROR', publication: null });
  f.control.offline = false;
  await f.publisher.approve(f.binding, f.id, f.approve);
  expect(f.writes()).toBe(0);
  await f.publisher.approve(f.binding, f.id, { ...f.approve, requestId: 'retry', expectedSequence: f.read().sequence });
  expect(f.writes()).toBe(1);
  expect(f.read().state).toBe('published');
});

it('confirms GitHub creation without depending on run capabilities after the write', async () => {
  const f = hosted();
  f.control.runInfoUnavailable = true;
  await f.publisher.approve(f.binding, f.id, f.approve);
  expect(f.read()).toMatchObject({ state: 'published', publication: { key: '42' } });
  expect(f.writes()).toBe(1);
});

it('reconciles a lost acknowledgement only from a unique verified issue, never a PR or another author', async () => {
  const f = hosted();
  f.control.lost = true;
  await f.publisher.approve(f.binding, f.id, f.approve);
  expect(f.read().state).toBe('uncertain');
  f.store.recoverInterrupted();
  const check = (requestId: string) => f.publisher.recheck(f.binding, f.id, {
    action: 'recheck', requestId, expectedSequence: f.read().sequence,
  });
  f.control.duplicate = true;
  await check('ambiguous');
  expect(f.read().state).toBe('uncertain');
  f.control.duplicate = false;
  f.sent()!['labels'] = [{ name: 'enhancement' }, 'added-by-automation'];
  await check('unique');
  expect(f.read()).toMatchObject({ state: 'published', publication: { key: '42', missingLabels: [], unverified: ['labels'] } });
  expect(f.writes()).toBe(1);
});

it('recovers the exact marker after a body append and reports the edit without dispatching again', async () => {
  const f = hosted();
  f.control.lost = true;
  await f.publisher.approve(f.binding, f.id, f.approve);
  const check = (requestId: string) => f.publisher.recheck(f.binding, f.id, {
    action: 'recheck', requestId, expectedSequence: f.read().sequence,
  });
  const issue = f.sent()!;
  const body = String(issue['body']);
  issue['body'] = body.replace(' -->', '-different -->');
  await check('wrong-marker');
  expect(f.read().state).toBe('uncertain');
  issue['body'] = `${body}\n\nUpdated after publication.`;
  await check('edited-body');
  expect(f.read()).toMatchObject({ state: 'published', publication: { key: '42', unverified: ['body'] } });
  expect(f.writes()).toBe(1);
});

it('rejects stale votes and never dispatches a changed payload or a new connection generation', async () => {
  const f = hosted();
  await expect(f.publisher.approve(f.binding, f.id, { ...f.approve, version: 2 })).rejects.toThrow('BRAINSTORM_NO_CONSENSUS');
  f.control.generation++;
  await f.publisher.approve(f.binding, f.id, f.approve);
  expect(f.read().state).toBe('ready');
  f.control.visual = true;
  await f.publisher.approve(f.binding, f.id, { ...f.approve, expectedSequence: f.read().sequence, requestId: 'retry' });
  expect(f.read().state).toBe('paused');
  expect(f.writes()).toBe(0);
});

it('allows fresh approval only after Classic Git proves a prepared create never moved the ref', async () => {
  const { db, connector, connectionId, binding: local, owner, git, initial } = await connectedFixture();
  const store = createBrainstormStore(db);
  const binding = { ownerId: owner.id, connectionId, generation: local.generation, provider: 'local_git', repositoryId: local.repositoryId } as const;
  const f = consensus(store, binding);
  store.command(binding, f.id, f.approve);
  const intent = store.publication.begin(f.id);
  const operations = createLocalGitStore(db);
  const pending = {
    ...binding, requestId: `issue:${intent.effectId}`, fingerprint: 'prepared-create', oldHead: local.head,
    intendedHead: initial, result: JSON.stringify({ value: '1', refs: [] }), state: 'prepared' as const,
  };
  operations.prepare(pending);
  store.recoverInterrupted();
  const items = connector.workItems(connectionId, owner);
  const publisher = createBrainstormPublisher({
    store, localItems: () => items, sync() {}, prepareCandidate: draft => draft,
    publishHosted: async () => { throw new Error('Unexpected hosted request'); },
  });
  const recheck = { action: 'recheck', expectedSequence: f.read().sequence, requestId: 'recover' } as const;
  await publisher.recheck(binding, f.id, recheck);
  expect(f.read()).toMatchObject({ state: 'ready', problem: 'ISSUE_NOT_CREATED', publication: null });
  await publisher.recheck(binding, f.id, recheck);
  await publisher.approve(binding, f.id, f.approve);
  expect(git('rev-parse', local.artifactBranch)).toBe(local.head);
  expect(await items.issues()).toHaveLength(0);

  const other = { ...pending, generation: local.generation + 1, requestId: 'issue:other' };
  operations.prepare(other);
  operations.fail(other);
  await expect(items.confirmedCreation('other')).rejects.toThrow('ISSUE_UPDATE_UNCERTAIN');
  await publisher.approve(binding, f.id, { ...f.approve, requestId: 'new-approval', expectedSequence: f.read().sequence });
  expect(f.read()).toMatchObject({ state: 'published', publication: { key: '1', unverified: [] } });
  expect(await items.issues()).toHaveLength(1);
});

it('recovers one Classic Git issue from its tracker receipt without touching the checkout or publishing the board', async () => {
  const { db, connector, connectionId, binding: local, owner, git, initial } = await connectedFixture();
  const store = createBrainstormStore(db);
  const items = connector.workItems(connectionId, owner);
  const binding = { ownerId: owner.id, connectionId, generation: local.generation, provider: 'local_git', repositoryId: local.repositoryId } as const;
  const f = consensus(store, binding);
  const publisher = createBrainstormPublisher({
    store, localItems: () => ({
      ...items,
      async create(...args) {
        await items.create(...args);
        throw new Error('Interrupted after the tracker write');
      },
    }),
    sync() {}, prepareCandidate: (draft, provider) => prepareIssueCandidate(draft, provider, false),
    publishHosted: async () => { throw new Error('unexpected hosted request'); },
  });
  await expect(items.confirmedCreation('not-dispatched')).rejects.toThrow('ISSUE_UPDATE_UNCERTAIN');
  const before = git('rev-parse', local.artifactBranch);
  git('checkout', '-q', local.artifactBranch);
  await publisher.approve(binding, f.id, f.approve);
  expect(f.read()).toMatchObject({ state: 'ready', problem: 'LOCAL_GIT_CHECKED_OUT' });
  git('checkout', '-q', 'main');
  await publisher.approve(binding, f.id, f.approve);
  expect(git('rev-parse', local.artifactBranch)).toBe(before);
  const approved = { ...f.approve, expectedSequence: f.read().sequence, requestId: 'retry' };
  await publisher.approve(binding, f.id, approved);
  expect(f.read().state).toBe('uncertain');
  await items.update('1', { requestId: 'rename', expectedRevision: '1', changes: { title: 'Edited after creation' } });
  const head = git('rev-parse', local.artifactBranch);
  store.recoverInterrupted();
  await publisher.recheck(binding, f.id, { action: 'recheck', requestId: 'recover', expectedSequence: f.read().sequence });
  await publisher.approve(binding, f.id, approved);
  expect(f.read().publication).toMatchObject({ key: '1', missingLabels: [], unverified: ['title', 'body', 'labels'] });
  expect(git('rev-parse', local.artifactBranch)).toBe(head);
  expect(JSON.parse(git('show', `${head}:local/counters.json`)).nextIssue).toBe(2);
  expect(await items.issues()).toHaveLength(1);
  expect(git('rev-parse', 'HEAD')).toBe(initial);
  expect(git('status', '--porcelain')).toBe('');
  expect(git('ls-tree', '-r', '--name-only', local.artifactBranch)).not.toMatch(/brainstorm|discussion/);
});
