import type SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiFailure } from '../../core/http/problems.js';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import { RECONCILE_DELAY_MS } from './constants.js';
import { createRunEffects } from './store/run-effects.js';
import { createRunStore } from './store/store.js';
import { copilotReviewSubject, createEffectsRunner, describeEffect, RunStopping } from './effects-runner.js';
import { createFakePorts, seedRun, type FakePull, planOf } from './fake-ports.test-helper.js';
import { createGitHubPort } from './github/github-port.js';
import { createGitHubRest } from '../../core/provider/github-rest.js';
import { marker } from './instructions/shared-instructions.js';
import type { PhaseContext } from './phase.js';
import { RunAccessLost, type EffectKind, type Plan, type WorkMode } from './types.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

type Input = { pieceId: string | null; kind: EffectKind; subject: string };
const plan: Plan = planOf({
  summary: 'Encode the cursor, then document large imports.',
  pieces: [
    { id: 'p1', title: 'Page cursor encoding', scope: 'Encode the import cursor.', acceptanceChecks: ['Pages 10k rows'], dependsOn: [] },
    { id: 'p2', title: 'Docs for large imports', scope: 'Document the cursor.', acceptanceChecks: ['Docs name it'], dependsOn: ['p1'] },
  ],
});
const commentInput = { pieceId: null, kind: 'post_comment', subject: 'comment:decision:1' } as const;
// Copilot's draft pull request for the parent issue.
const draftPull = (number: number): FakePull => ({
  number, url: `https://github.com/org/repo/pull/${number}`, headSha: 'abc', headRef: `copilot/pull-${number}`, headRepoId: '7',
  baseRef: 'main', state: 'open', merged: false, draft: true, authorLogin: 'Copilot', files: [], complete: true,
  closingIssueNumbers: [42],
});

function fixture(mode: WorkMode = 'factory_managed') {
  const db = openMigratedTestDb();
  databases.push(db);
  const clock = { now: 1_000_000 };
  const now = () => clock.now;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const ports = createFakePorts();
  ports.state.now = now;
  const run = seedRun(db, store, { workMode: mode });
  const runner = createEffectsRunner({ effects, store, now });
  const ctx: PhaseContext = { run, ports, store, effects: runner, now, newId: () => 'unused', signal: undefined };
  const postComment = async () =>
    (await ports.github.createComment(42, `Plan approved\n\n${marker(run.id, commentInput.subject)}`)).id;
  // Leaves an effect uncertain: its response is lost after it acted, or its call failed before acting.
  async function uncertain(target: string, acted: boolean, input: Input, act: () => Promise<string>) {
    if (acted) ports.fault(target, 'lose');
    else ports.fault(target, 'refuse', 'PROVIDER_ERROR');
    await expect(runner.perform(ctx, input, act)).resolves.toMatchObject({ status: 'uncertain' });
  }
  async function settleLater() {
    clock.now += RECONCILE_DELAY_MS;
    await expect(runner.settle(ctx)).resolves.toEqual([]);
  }
  // Files the plan's pieces as issues #43 and #44.
  async function filePieces() {
    store.createPieces(run.id, plan);
    for (const { id, title } of plan.pieces) {
      const issue = await ports.github.createIssue({ title, body: id });
      store.updatePiece(run.id, id, { issueNumber: issue.number, issueId: issue.id, issueUrl: issue.url });
    }
  }
  const find = (kind: EffectKind, subject: string) => effects.find(run.id, kind, subject);
  return { clock, effects, ports, run, runner, ctx, store, find, postComment, uncertain, settleLater, filePieces };
}

it('performs once and replays the confirmation', async () => {
  const { ctx, runner, ports, store, run, find, postComment } = fixture();
  const act = vi.fn(postComment);
  await expect(runner.perform(ctx, commentInput, act)).resolves.toEqual({ status: 'confirmed', ref: '9001' });
  await expect(runner.perform(ctx, commentInput, act)).resolves.toEqual({ status: 'confirmed', ref: '9001' });
  expect(act).toHaveBeenCalledOnce();
  expect(ports.calls).toEqual(['github.createComment']);
  expect(find('post_comment', 'comment:decision:1')).toMatchObject({
    state: 'confirmed', providerRef: '9001', attempts: 1, connectionGeneration: 1,
  });
  expect(store.activity(run.id, 10)).toEqual([
    { id: expect.any(Number), runId: run.id, pieceId: null, kind: 'effect', label: 'Posted a comment', occurredAt: 1_000_000 },
  ]);
});

it('marks a lost response uncertain and does not act again', async () => {
  const { ctx, runner, ports, effects, run, find, postComment } = fixture();
  ports.fault('github.createComment', 'lose');
  const act = vi.fn(postComment);
  const uncertain = expect.objectContaining({ subject: 'comment:decision:1', state: 'uncertain', problemCode: 'PROVIDER_ERROR' });
  await expect(runner.perform(ctx, commentInput, act)).resolves.toEqual({ status: 'uncertain', effect: uncertain });
  await expect(runner.perform(ctx, commentInput, act)).resolves.toEqual({ status: 'uncertain', effect: uncertain });
  expect(act).toHaveBeenCalledOnce();
  expect(ports.state.comments.map(({ id }) => id)).toEqual(['9001']);

  const aborted = { pieceId: null, kind: 'post_comment', subject: 'comment:plan' } as const;
  await expect(runner.perform(ctx, aborted, async () => { throw new DOMException('The operation was aborted.', 'AbortError'); }))
    .resolves.toMatchObject({ status: 'uncertain', effect: { state: 'uncertain', problemCode: 'PROVIDER_ERROR' } });

  const inFlight = effects.reserve({ runId: run.id, pieceId: 'p1', kind: 'assign_copilot', subject: 'assign:p1:1', generation: 1 });
  effects.begin(inFlight.id);
  const assign = vi.fn(async () => 'copilot');
  await expect(runner.perform(ctx, { pieceId: 'p1', kind: 'assign_copilot', subject: 'assign:p1:1' }, assign))
    .resolves.toMatchObject({ status: 'uncertain', effect: { id: inFlight.id, state: 'in_flight' } });
  expect(assign).not.toHaveBeenCalled();
  expect(find('assign_copilot', 'assign:p1:1')?.attempts).toBe(1);
});

it('fails on ACCESS_DENIED', async () => {
  const { ctx, runner, ports, find, postComment } = fixture();
  const codes = ['ACCESS_DENIED', 'NOT_FOUND', 'INVALID_REQUEST', 'CAPABILITY_UNAVAILABLE'] as const;
  for (const [index, code] of codes.entries()) {
    if (code === 'ACCESS_DENIED') ports.fault('github.createComment', 'refuse');
    else ports.fault('github.createComment', 'refuse', code);
    const act = vi.fn(postComment);
    const input = { ...commentInput, subject: `comment:decision:${index + 1}` };
    await expect(runner.perform(ctx, input, act)).resolves.toEqual({ status: 'failed', code });
    await expect(runner.perform(ctx, input, act)).resolves.toEqual({ status: 'failed', code });
    expect(act).toHaveBeenCalledOnce();
    expect(find('post_comment', input.subject)).toMatchObject({ state: 'failed', problemCode: code });
  }
  expect(ports.state.comments).toEqual([]);
});

it('defers on RATE_LIMITED', async () => {
  const { ctx, runner, ports, find, postComment } = fixture();
  ports.fault('github.createComment', 'rate_limit');
  const act = vi.fn(postComment);
  await expect(runner.perform(ctx, commentInput, act)).resolves.toEqual({ status: 'deferred', retryAfter: 5 });
  // A deferral isn't an attempt whose outcome went uncertain, so it doesn't count toward the retry cap.
  expect(find('post_comment', 'comment:decision:1')).toMatchObject({ state: 'reserved', problemCode: null, attempts: 0 });
  await expect(runner.perform(ctx, commentInput, act)).resolves.toEqual({ status: 'confirmed', ref: '9001' });
  expect(act).toHaveBeenCalledTimes(2);

  const unhinted = { pieceId: null, kind: 'post_comment', subject: 'comment:decision:2' } as const;
  await expect(runner.perform(ctx, unhinted, async () => { throw new ApiFailure('RATE_LIMITED'); }))
    .resolves.toEqual({ status: 'deferred', retryAfter: 60 });
});

it('throws REAUTH_REQUIRED when the token is rejected', async () => {
  const { ctx, runner, ports, find, postComment } = fixture();
  ports.fault('github.createComment', 'reauth');
  const rejected = runner.perform(ctx, commentInput, postComment);
  await expect(rejected).rejects.toBeInstanceOf(RunAccessLost);
  await expect(rejected).rejects.toMatchObject({ code: 'REAUTH_REQUIRED', generation: null });
  expect(find('post_comment', 'comment:decision:1')).toMatchObject({ state: 'reserved', attempts: 0 });

  const assignment = { pieceId: null, kind: 'assign_copilot', subject: 'assign:plan:1' } as const;
  await expect(runner.perform(ctx, assignment, async () => { throw new ApiFailure('COPILOT_REAUTH_REQUIRED'); }))
    .rejects.toMatchObject({ code: 'REAUTH_REQUIRED' });
  expect(find('assign_copilot', 'assign:plan:1')?.state).toBe('reserved');
  expect(ports.state.comments).toEqual([]);
});

it('makes no new effect once the run is stopping or has ended, leaving it reserved', async () => {
  const { ctx, runner, ports, store, run, find, postComment } = fixture();
  const act = vi.fn(postComment);
  store.transition(run.id, ['planning'], 'stopping');
  await expect(runner.perform(ctx, commentInput, act)).rejects.toBeInstanceOf(RunStopping);
  store.transition(run.id, ['stopping'], 'stopped');
  await expect(runner.perform(ctx, commentInput, act)).rejects.toBeInstanceOf(RunStopping);
  expect(act).not.toHaveBeenCalled();
  expect(ports.calls).toEqual([]);
  expect(find('post_comment', 'comment:decision:1')).toMatchObject({ state: 'reserved', attempts: 0 });
});

it('still replays a confirmed effect, and reports an unresolved one uncertain, on a stopping run', async () => {
  const { ctx, runner, effects, store, run, postComment } = fixture();
  const act = vi.fn(postComment);
  await runner.perform(ctx, commentInput, act);
  const assign = { pieceId: 'p1', kind: 'assign_copilot', subject: 'assign:p1:1' } as const;
  effects.begin(effects.reserve({ ...assign, runId: run.id, generation: 1 }).id);
  store.transition(run.id, ['planning'], 'stopping');
  const again = vi.fn(async () => 'copilot');
  await expect(runner.perform(ctx, commentInput, act)).resolves.toEqual({ status: 'confirmed', ref: '9001' });
  await expect(runner.perform(ctx, assign, again)).resolves.toMatchObject({ status: 'uncertain', effect: { state: 'in_flight' } });
  expect(act).toHaveBeenCalledOnce();
  expect(again).not.toHaveBeenCalled();
});

it('waits 10 seconds before reconciling', async () => {
  const { ctx, runner, ports, clock, find, postComment } = fixture();
  ports.fault('github.createComment', 'lose');
  await runner.perform(ctx, commentInput, postComment);
  ports.fault('github.approveWorkflowRun', 'refuse');
  const approval = { pieceId: 'p1', kind: 'approve_workflow_run', subject: 'approve:901:abc' } as const;
  await runner.perform(ctx, approval, async () => {
    await ports.github.approveWorkflowRun('901');
    return '901';
  });

  clock.now += 9_999;
  await expect(runner.settle(ctx)).resolves.toEqual([]);
  expect(find('post_comment', 'comment:decision:1')?.state).toBe('uncertain');
  clock.now += 1;
  await expect(runner.settle(ctx)).resolves.toEqual([]);
  expect(find('post_comment', 'comment:decision:1')).toMatchObject({ state: 'confirmed', providerRef: '9001' });
  expect(find('approve_workflow_run', approval.subject)).toMatchObject({ state: 'failed', problemCode: 'ACCESS_DENIED' });
  expect(ports.calls).toEqual(['github.createComment', 'github.approveWorkflowRun', 'github.findCommentByMarker']);
});

it('releases an absent comment for a retry', async () => {
  const { ctx, runner, ports, run, find, settleLater } = fixture();
  const input = { pieceId: null, kind: 'post_comment', subject: 'comment:plan' } as const;
  const act = vi.fn(async () => (await ports.github.createComment(42, `Plan\n\n${marker(run.id, 'comment:plan')}`)).id);
  ports.fault('github.createComment', 'refuse', 'PROVIDER_ERROR');
  await expect(runner.perform(ctx, input, act)).resolves.toMatchObject({ status: 'uncertain' });

  await settleLater();
  expect(find('post_comment', 'comment:plan')).toMatchObject({ state: 'reserved', problemCode: null });
  await expect(runner.perform(ctx, input, act)).resolves.toEqual({ status: 'confirmed', ref: '9001' });
  expect(ports.state.comments).toEqual([expect.objectContaining({ id: '9001', issueNumber: 42 })]);
  expect(ports.calls).toEqual(['github.createComment', 'github.findCommentByMarker', 'github.createComment']);
});

it('fails an effect proven absent after its third uncertain attempt', async () => {
  const { ctx, runner, ports, store, run, find, settleLater, filePieces } = fixture();
  await filePieces();
  store.updatePiece(run.id, 'p1', { blocker: 'effect_uncertain' });
  const input = { pieceId: 'p1', kind: 'assign_copilot', subject: 'assign:plan:1' } as const;
  const act = vi.fn(async () => {
    await ports.github.assignCopilot(42, { baseBranch: 'main', instructions: 'Write the plan.', model: 'gpt-5' });
    return 'copilot';
  });
  for (const attempt of [1, 2]) {
    ports.fault('github.assignCopilot', 'refuse', 'PROVIDER_ERROR');
    await expect(runner.perform(ctx, input, act)).resolves.toMatchObject({ status: 'uncertain' });
    await settleLater();
    expect(find('assign_copilot', input.subject)).toMatchObject({ state: 'reserved', attempts: attempt });
    // A rate-limited attempt never went uncertain, so it doesn't count.
    ports.fault('github.assignCopilot', 'rate_limit');
    await expect(runner.perform(ctx, input, act)).resolves.toMatchObject({ status: 'deferred' });
  }
  ports.fault('github.assignCopilot', 'refuse', 'PROVIDER_ERROR');
  await expect(runner.perform(ctx, input, act)).resolves.toMatchObject({ status: 'uncertain' });
  await settleLater();
  expect(find('assign_copilot', input.subject)).toMatchObject({ state: 'failed', problemCode: 'PROVIDER_ERROR', attempts: 3 });
  // The piece's own refused path takes over, so it is no longer blocked on the effect's outcome.
  expect(store.pieces(run.id)[0]?.blocker).toBeNull();
  await expect(runner.perform(ctx, input, act)).resolves.toEqual({ status: 'failed', code: 'PROVIDER_ERROR' });
  expect(act).toHaveBeenCalledTimes(5);
  expect(ports.state.issues.find(({ number }) => number === 42)?.assigneeLogins).toEqual([]);
});

it('leaves a lookup that the worker aborted to the engine', async () => {
  const { ctx, runner, ports, clock, find, postComment } = fixture();
  ports.fault('github.createComment', 'lose');
  await runner.perform(ctx, commentInput, postComment);
  clock.now += RECONCILE_DELAY_MS;
  const worker = new AbortController();
  ports.state.signal = worker.signal;
  ports.fault('github.findCommentByMarker', 'hang');
  const settling = runner.settle({ ...ctx, signal: worker.signal });
  worker.abort();
  await expect(settling).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  expect(find('post_comment', 'comment:decision:1')?.state).toBe('uncertain');
});

it("looks for a findings comment on the piece's pull request", async () => {
  const { ports, run, store, find, filePieces, uncertain, settleLater } = fixture();
  await filePieces();
  ports.state.pulls.push({
    number: 61, url: 'https://github.com/org/repo/pull/61', headSha: 'abc', headRef: 'copilot/p1', headRepoId: '7', baseRef: 'main',
    state: 'open', merged: false, draft: true, authorLogin: 'Copilot', files: [], complete: true, closingIssueNumbers: [43],
  });
  store.updatePiece(run.id, 'p1', { prNumber: 61, prUrl: 'https://github.com/org/repo/pull/61', headSha: 'abc' });
  const subject = 'findings:p1:1';
  await uncertain('github.createComment', true, { pieceId: 'p1', kind: 'post_comment', subject },
    async () => (await ports.github.createComment(61, `Findings\n\n${marker(run.id, subject)}`)).id);
  const lookup = vi.spyOn(ports.github, 'findCommentByMarker');
  await settleLater();
  // The search reaches 5 minutes before the reservation, made at 1,000,000.
  expect(lookup).toHaveBeenCalledExactlyOnceWith(61, marker(run.id, subject), 700_000);
  expect(find('post_comment', subject)).toMatchObject({ state: 'confirmed', providerRef: '9001' });
});

it("reconciles a GitHub-managed comment by its marker on the run's pull request", async () => {
  const { ctx, runner, ports, store, run, clock, find, uncertain } = fixture('github_managed');
  ports.state.pulls.push(draftPull(50));
  store.setPull(run.id, { number: 50, url: 'https://github.com/org/repo/pull/50', headSha: 'abc' });
  const pulled = { ...ctx, run: store.run(run.id)! };
  const input = { pieceId: 'p1', kind: 'post_comment', subject: 'mention:implement:p1:1' } as const;
  const act = vi.fn(async () =>
    (await ports.github.createComment(50, `@copilot Implement piece p1.\n\n${marker(run.id, input.subject)}`)).id);
  await uncertain('github.createComment', true, input, act);
  const lookup = vi.spyOn(ports.github, 'findCommentByMarker');

  clock.now += RECONCILE_DELAY_MS;
  await expect(runner.settle(pulled)).resolves.toEqual([]);
  expect(lookup).toHaveBeenCalledExactlyOnceWith(50, marker(run.id, input.subject), 700_000);
  expect(find('post_comment', input.subject)).toMatchObject({ state: 'confirmed', providerRef: '9001' });
  await expect(runner.perform(pulled, input, act)).resolves.toEqual({ status: 'confirmed', ref: '9001' });
  expect(act).toHaveBeenCalledOnce();
  expect(ports.state.comments).toEqual([expect.objectContaining({ id: '9001', issueNumber: 50 })]);
});

it('reconciles one native Copilot review request by pull request and head SHA', async () => {
  const { ctx, runner, ports, store, run, clock, find } = fixture('github_managed');
  ports.state.pulls.push(draftPull(50));
  store.setPull(run.id, { number: 50, url: 'https://github.com/org/repo/pull/50', headSha: 'abc' });
  const pulled = { ...ctx, run: store.run(run.id)! };
  const subject = copilotReviewSubject(50, 'abc');
  const input = { pieceId: 'p1', kind: 'request_copilot_review', subject } as const;
  const act = vi.fn(async () => {
    const requested = await ports.github.requestCopilotReview({ pullNumber: 50 });
    return requested.status === 'pending' || requested.status === 'already_pending'
      ? requested.providerRef
      : Promise.reject(new ApiFailure('PROVIDER_ERROR'));
  });

  ports.fault('github.requestCopilotReview', 'lose');
  await expect(runner.perform(pulled, input, act)).resolves.toMatchObject({ status: 'uncertain' });
  clock.now += RECONCILE_DELAY_MS;
  await expect(runner.settle(pulled)).resolves.toEqual([]);
  expect(find('request_copilot_review', subject)).toMatchObject({
    state: 'confirmed', providerRef: 'RR_fake_1', attempts: 1,
  });
  await expect(runner.perform(pulled, input, act)).resolves.toEqual({ status: 'confirmed', ref: 'RR_fake_1' });
  expect(act).toHaveBeenCalledOnce();
  expect(ports.state.copilotReviews).toEqual([
    expect.objectContaining({ pullNumber: 50, headSha: 'abc', state: 'pending' }),
  ]);
  expect(copilotReviewSubject(50, 'def')).not.toBe(subject);
});

it('releases an uncertain native review request when no review exists for its head', async () => {
  const { ctx, runner, ports, clock, find } = fixture('github_managed');
  const subject = copilotReviewSubject(50, 'abc');
  const input = { pieceId: 'p1', kind: 'request_copilot_review', subject } as const;
  ports.fault('github.requestCopilotReview', 'refuse', 'PROVIDER_ERROR');
  await runner.perform(ctx, input, async () => {
    const requested = await ports.github.requestCopilotReview({ pullNumber: 50 });
    throw new Error(`Unexpected ${requested.status}`);
  });
  clock.now += RECONCILE_DELAY_MS;
  await expect(runner.settle(ctx)).resolves.toEqual([]);
  expect(find('request_copilot_review', subject)).toMatchObject({ state: 'reserved', attempts: 1, providerRef: null });
});

const copilotReviewer = { login: 'copilot-pull-request-reviewer[bot]' };

// A native review request whose response was lost, reconciled against the real GitHub port and a scripted GitHub.
async function lostReviewRequest(responses: Response[]) {
  const { ctx, runner, ports, clock, find } = fixture('github_managed');
  clock.now = Date.parse('2026-12-06T21:13:43Z');
  const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError('Connection closed'));
  for (const response of responses) fetcher.mockResolvedValueOnce(response);
  const github = createGitHubPort({ rest: createGitHubRest({ token: 'ghu_search', fetcher }), owner: 'org', name: 'repo', repoId: '7' });
  const real = { ...ctx, ports: { ...ports, github } };
  const subject = copilotReviewSubject(50, 'abc');
  const input = { pieceId: 'p1', kind: 'request_copilot_review', subject } as const;
  const act = vi.fn(async () => {
    const requested = await github.requestCopilotReview({ pullNumber: 50 });
    return 'providerRef' in requested ? requested.providerRef : 'retry';
  });
  await expect(runner.perform(real, input, act)).resolves.toMatchObject({ status: 'uncertain' });
  clock.now += RECONCILE_DELAY_MS;
  return { runner, real, input, act, settle: () => runner.settle(real), find: () => find('request_copilot_review', subject) };
}

it('confirms a lost native review request from the review submitted after it, and does not ask again', async () => {
  const { runner, real, input, act, settle, find } = await lostReviewRequest([
    Response.json([{
      id: 72, node_id: 'PRR_after_request', state: 'COMMENTED', is_copilot_code_review: true, commit_id: 'abc',
      submitted_at: '2026-12-06T21:15:36Z', user: copilotReviewer,
    }]),
    Response.json([]),
    Response.json([]),
  ]);
  await expect(settle()).resolves.toEqual([]);
  expect(find()).toMatchObject({ state: 'confirmed', providerRef: 'PRR_after_request', attempts: 1 });
  await expect(runner.perform(real, input, act)).resolves.toEqual({ status: 'confirmed', ref: 'PRR_after_request' });
  expect(act).toHaveBeenCalledOnce();
});

it('asks again for a lost native review request when the only review of its head came before it', async () => {
  const { runner, real, input, act, settle, find } = await lostReviewRequest([
    Response.json([{
      id: 71, node_id: 'PRR_before_request', state: 'COMMENTED', is_copilot_code_review: true, commit_id: 'abc',
      submitted_at: '2026-12-06T21:10:00Z', user: copilotReviewer,
    }]),
    Response.json({ node_id: 'RR_again', state: 'PENDING' }, { status: 201 }),
  ]);
  // Nothing is unresolved, so the piece is not held for an uncertain effect.
  await expect(settle()).resolves.toEqual([]);
  expect(find()).toMatchObject({ state: 'reserved', attempts: 1 });
  await expect(runner.perform(real, input, act)).resolves.toEqual({ status: 'confirmed', ref: 'RR_again' });
  expect(act).toHaveBeenCalledTimes(2);
});

it('abandons an uncertain native review request at its fallback deadline', async () => {
  const { ctx, runner, ports, clock, find } = fixture('github_managed');
  ports.state.pulls.push(draftPull(50));
  const subject = copilotReviewSubject(50, 'abc');
  const input = { pieceId: 'p1', kind: 'request_copilot_review', subject } as const;
  ports.fault('github.requestCopilotReview', 'lose');
  await runner.perform(ctx, input, async () => {
    const requested = await ports.github.requestCopilotReview({ pullNumber: 50 });
    return 'providerRef' in requested ? requested.providerRef : 'retry';
  });
  clock.now += 1_800_000;
  await expect(runner.settle(ctx)).resolves.toEqual([]);
  expect(find('request_copilot_review', subject)).toMatchObject({ state: 'failed', problemCode: 'PROVIDER_ERROR' });
});

it('caps rate-limited native review reconciliation at the fallback deadline', async () => {
  const { ctx, runner, ports, clock } = fixture('github_managed');
  ports.state.pulls.push(draftPull(50));
  const subject = copilotReviewSubject(50, 'abc');
  const input = { pieceId: 'p1', kind: 'request_copilot_review', subject } as const;
  ports.fault('github.requestCopilotReview', 'lose');
  await runner.perform(ctx, input, async () => {
    const requested = await ports.github.requestCopilotReview({ pullNumber: 50 });
    return 'providerRef' in requested ? requested.providerRef : 'retry';
  });
  clock.now += 1_800_000 - 45_000;
  ports.fault('github.observeCopilotReview', 'rate_limit');
  await expect(runner.settle(ctx)).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter: 5 });

  clock.now += 40_000;
  vi.spyOn(ports.github, 'observeCopilotReview').mockRejectedValueOnce(new ApiFailure('RATE_LIMITED', 120));
  await expect(runner.settle(ctx)).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter: 5 });
});

it('leaves an uncertain comment unresolved until a complete search of the comments since its reservation settles it', async () => {
  const { ctx, runner, ports, clock, run, find } = fixture();
  const input = { pieceId: null, kind: 'post_comment', subject: 'comment:plan' } as const;
  ports.fault('github.createComment', 'refuse', 'PROVIDER_ERROR');
  await runner.perform(ctx, input, async () => (await ports.github.createComment(42, `Plan\n\n${marker(run.id, 'comment:plan')}`)).id);
  // The parent issue has more recent comments than one search reads, and none of those it reads has the marker.
  const fetcher = vi.fn<typeof fetch>(async () =>
    Response.json([], { headers: { link: '<https://api.github.com/repositories/7/issues/42/comments?page=next>; rel="next"' } }));
  const github = createGitHubPort({ rest: createGitHubRest({ token: 'ghu_search', fetcher }), owner: 'org', name: 'repo', repoId: '7' });
  const searching = { ...ctx, ports: { ...ports, github } };

  clock.now += RECONCILE_DELAY_MS;
  await expect(runner.settle(searching)).resolves.toEqual([expect.objectContaining({ subject: 'comment:plan', state: 'uncertain' })]);
  expect(find('post_comment', 'comment:plan')).toMatchObject({ state: 'uncertain', attempts: 1 });
  expect(fetcher).toHaveBeenCalledTimes(10);
  expect(fetcher.mock.calls[0]?.[0]).toBe('https://api.github.com/repos/org/repo/issues/42/comments?since=1970-01-01T00%3A11%3A40.000Z&per_page=100');

  fetcher.mockImplementation(async () => Response.json([]));
  await expect(runner.settle(searching)).resolves.toEqual([]);
  expect(find('post_comment', 'comment:plan')).toMatchObject({ state: 'reserved', attempts: 1 });
});

it('leaves a write uncertain when its account can no longer be verified', async () => {
  const { ctx, runner, ports, postComment } = fixture();
  ports.fault('github.createComment', 'refuse', 'ACCESS_UNVERIFIED');
  await expect(runner.perform(ctx, commentInput, postComment))
    .resolves.toMatchObject({ status: 'uncertain', effect: { state: 'uncertain', problemCode: 'ACCESS_UNVERIFIED' } });
});

it('reports unknown when the lookup fails', async () => {
  const { ctx, runner, ports, clock, effects, run, find, postComment } = fixture();
  ports.fault('github.createComment', 'lose');
  await runner.perform(ctx, commentInput, postComment);
  const orphan = effects.reserve({ runId: run.id, pieceId: null, kind: 'post_comment', subject: 'findings:p9:1', generation: 1 });
  effects.begin(orphan.id);
  effects.uncertain(orphan.id, 'PROVIDER_ERROR');

  clock.now += RECONCILE_DELAY_MS;
  ports.fault('github.findCommentByMarker', 'refuse', 'TEMPORARILY_UNAVAILABLE');
  await expect(runner.settle(ctx)).resolves.toEqual([
    expect.objectContaining({ subject: 'comment:decision:1', state: 'uncertain' }), expect.objectContaining({ id: orphan.id }),
  ]);
  expect(find('post_comment', 'comment:decision:1')?.state).toBe('uncertain');
  expect(find('post_comment', 'findings:p9:1')?.state).toBe('uncertain');
  expect(ports.calls).toEqual(['github.createComment', 'github.findCommentByMarker']);
});

it('keeps an effect uncertain while its lookup is rate limited or its grants no longer act for the requester', async () => {
  const { ctx, runner, ports, clock, find, postComment } = fixture();
  ports.fault('github.createComment', 'lose');
  await runner.perform(ctx, commentInput, postComment);
  clock.now += RECONCILE_DELAY_MS;
  ports.fault('github.findCommentByMarker', 'rate_limit');
  await expect(runner.settle(ctx)).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter: 5 });
  ports.fault('github.findCommentByMarker', 'reauth');
  const rejected = runner.settle(ctx);
  await expect(rejected).rejects.toBeInstanceOf(RunAccessLost);
  await expect(rejected).rejects.toMatchObject({ code: 'REAUTH_REQUIRED' });
  ports.fault('github.findCommentByMarker', 'refuse');
  await expect(runner.settle(ctx)).rejects.toMatchObject({ code: 'ACCESS_LOST' });
  ports.fault('github.findCommentByMarker', 'refuse', 'ACCESS_UNVERIFIED');
  await expect(runner.settle(ctx)).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
  expect(find('post_comment', 'comment:decision:1')?.state).toBe('uncertain');
});

it("clears a piece's effect_uncertain blocker once none of its effects is unresolved", async () => {
  const { ctx, runner, ports, store, run, clock, find, filePieces, uncertain } = fixture();
  await filePieces();
  const assignment = { baseBranch: 'main', instructions: 'Write the plan.', model: 'gpt-5' };
  const assign = async () => {
    await ports.github.assignCopilot(42, assignment);
    return 'copilot';
  };
  await uncertain('github.assignCopilot', true, { pieceId: 'p1', kind: 'assign_copilot', subject: 'assign:p1:1' }, assign);
  await uncertain('github.assignCopilot', false, { pieceId: 'p1', kind: 'assign_copilot', subject: 'assign:p1:2' }, assign);
  await uncertain('github.assignCopilot', true, { pieceId: 'p2', kind: 'assign_copilot', subject: 'assign:p2:1' }, assign);
  store.updatePiece(run.id, 'p1', { blocker: 'effect_uncertain' });
  store.updatePiece(run.id, 'p2', { blocker: 'reviewer_failed' });

  // p1's second effect is confirmed, but its first stays unknown, so p1 stays blocked; p2 keeps its other blocker.
  clock.now += RECONCILE_DELAY_MS;
  ports.fault('github.issue', 'refuse', 'PROVIDER_ERROR');
  await expect(runner.settle(ctx)).resolves.toEqual([expect.objectContaining({ subject: 'assign:p1:1' })]);
  expect([find('assign_copilot', 'assign:p1:2')?.state, find('assign_copilot', 'assign:p2:1')?.state]).toEqual(['confirmed', 'confirmed']);
  expect(store.pieces(run.id).map(({ blocker }) => blocker)).toEqual(['effect_uncertain', 'reviewer_failed']);

  await expect(runner.settle(ctx)).resolves.toEqual([]);
  expect(find('assign_copilot', 'assign:p1:1')?.state).toBe('confirmed');
  expect(store.pieces(run.id).map(({ blocker }) => blocker)).toEqual([null, 'reviewer_failed']);
});

it("reconciles the planner's assignment and unassignment unconditionally on the parent issue", async () => {
  const { ports, store, run, find, uncertain, settleLater } = fixture('github_managed');
  const assignment = { baseBranch: 'main', instructions: 'Write the plan documents.', model: 'gpt-5' };
  const assign = async () => {
    await ports.github.assignCopilot(42, assignment);
    return 'copilot';
  };
  const unassign = async () => {
    await ports.github.unassignCopilot(42);
    return 'unassigned';
  };
  const lookup = vi.spyOn(ports.github, 'issue');

  // Absent assignment releases for retry; confirmed assignment records 'copilot'.
  await uncertain('github.assignCopilot', false, { pieceId: null, kind: 'assign_copilot', subject: 'assign:plan:1' }, assign);
  await settleLater();
  expect(find('assign_copilot', 'assign:plan:1')?.state).toBe('reserved');

  await uncertain('github.assignCopilot', true, { pieceId: null, kind: 'assign_copilot', subject: 'assign:plan:2' }, assign);
  await settleLater();
  expect(find('assign_copilot', 'assign:plan:2')).toMatchObject({ state: 'confirmed', providerRef: 'copilot' });

  // Absent unassignment releases for retry; confirmed unassignment records 'unassigned'.
  await uncertain('github.unassignCopilot', false, { pieceId: null, kind: 'unassign_copilot', subject: 'unassign:plan:3' }, unassign);
  await settleLater();
  expect(find('unassign_copilot', 'unassign:plan:3')?.state).toBe('reserved');

  await uncertain('github.unassignCopilot', true, { pieceId: null, kind: 'unassign_copilot', subject: 'unassign:plan:4' }, unassign);
  await settleLater();
  expect(find('unassign_copilot', 'unassign:plan:4')).toMatchObject({ state: 'confirmed', providerRef: 'unassigned' });

  // A deleted parent issue holds no assignment.
  await uncertain('github.assignCopilot', false, { pieceId: null, kind: 'assign_copilot', subject: 'assign:plan:5' }, assign);
  ports.state.issues = [];
  await settleLater();
  expect(find('assign_copilot', 'assign:plan:5')?.state).toBe('reserved');

  expect(lookup.mock.calls).toEqual([[42], [42], [42], [42], [42]]);
  expect(store.activity(run.id, 10).map(({ label, pieceId }) => [label, pieceId]))
    .toEqual([['Unassigned Copilot', null], ['Assigned Copilot', null]]);
});

it('confirms an approval once the workflow run is no longer held', async () => {
  const { ports, find, uncertain, settleLater } = fixture();
  const held = (id: string) => ({
    id, status: 'completed', conclusion: 'action_required', event: 'pull_request', headSha: 'abc', pullNumbers: [61], url: null,
  });
  ports.state.workflowRuns.push(held('901'), held('902'), { ...held('903'), conclusion: 'success' });
  const approve = (id: string) => async () => {
    await ports.github.approveWorkflowRun(id);
    return id;
  };
  await uncertain('github.approveWorkflowRun', true, { pieceId: 'p1', kind: 'approve_workflow_run', subject: 'approve:901:abc' }, approve('901'));
  await uncertain('github.approveWorkflowRun', false, { pieceId: 'p1', kind: 'approve_workflow_run', subject: 'approve:902:abc' }, approve('902'));

  await settleLater();
  expect(find('approve_workflow_run', 'approve:901:abc')).toMatchObject({ state: 'confirmed', providerRef: '901' });
  expect(find('approve_workflow_run', 'approve:902:abc')?.state).toBe('reserved');
});

it('reconciles marking the pull request ready', async () => {
  const { ports, store, run, find, uncertain, settleLater } = fixture('github_managed');
  ports.state.pulls.push(draftPull(12));
  const input = { pieceId: null, kind: 'mark_ready', subject: 'ready:12' } as const;
  const act = vi.fn(async () => {
    await ports.github.markReadyForReview(12);
    return 'ready';
  });
  // The request failed before GitHub acted, so the pull request is still a draft.
  await uncertain('github.markReadyForReview', false, input, act);
  await settleLater();
  expect(find('mark_ready', 'ready:12')).toMatchObject({ state: 'reserved', attempts: 1 });

  await uncertain('github.markReadyForReview', true, input, act);
  await settleLater();
  expect(ports.state.pulls[0]?.draft).toBe(false);
  expect(find('mark_ready', 'ready:12')).toMatchObject({ state: 'confirmed', providerRef: 'ready', attempts: 2 });
  expect(store.activity(run.id, 1)).toMatchObject([
    { kind: 'effect', label: 'Marked the pull request ready for review', pieceId: null },
  ]);
});

it('names an effect by its kind and piece', () => {
  expect(describeEffect({ kind: 'post_comment', subject: 'findings:p2:1', pieceId: null })).toBe('post comment for piece p2');
  expect(describeEffect({ kind: 'post_comment', subject: 'comment:plan', pieceId: null })).toBe('post comment');
  expect(describeEffect({ kind: 'push_branch', subject: 'push:factory/issue-42:abc', pieceId: 'p3' })).toBe('push the run branch for piece p3');
});

it('names no piece for run-wide GitHub-managed subjects', () => {
  expect(describeEffect({ kind: 'assign_copilot', subject: 'assign:plan:1', pieceId: null })).toBe('assign Copilot');
  expect(describeEffect({ kind: 'post_comment', subject: 'mention:revise:2', pieceId: null })).toBe('post comment');
  expect(describeEffect({ kind: 'mark_ready', subject: 'ready:12', pieceId: null })).toBe('mark the pull request ready for review');
  expect(describeEffect({ kind: 'merge_pull', subject: 'merge:12:abc', pieceId: null })).toBe('merge the pull request');
  expect(describeEffect({ kind: 'request_copilot_review', subject: 'copilot-review:12:abc', pieceId: 'p1' }))
    .toBe('request a Copilot code review for piece p1');
});

it('reconciles an uncertain merge_pull effect against pull.merged', async () => {
  const { ports, store, run, find, runner, ctx, settleLater } = fixture('github_managed');
  ports.state.pulls.push({ ...draftPull(12), draft: false });
  const input = { pieceId: null, kind: 'merge_pull', subject: 'merge:12:abc' } as const;
  const mergeFailure = async () => { throw new ApiFailure('PROVIDER_ERROR'); };

  await expect(runner.perform(ctx, input, mergeFailure)).resolves.toMatchObject({ status: 'uncertain' });
  await settleLater();
  expect(find('merge_pull', 'merge:12:abc')).toMatchObject({ state: 'reserved', attempts: 1 });

  await expect(runner.perform(ctx, input, async () => {
    ports.state.pulls[0]!.merged = true;
    ports.state.pulls[0]!.state = 'closed';
    throw new ApiFailure('PROVIDER_ERROR');
  })).resolves.toMatchObject({ status: 'uncertain' });
  await settleLater();
  expect(find('merge_pull', 'merge:12:abc')).toMatchObject({ state: 'confirmed', providerRef: 'merged', attempts: 2 });
  expect(store.activity(run.id, 1)).toMatchObject([
    { kind: 'effect', label: 'Merged the pull request', pieceId: null },
  ]);
});

it('handles malformed, pending-without-ref, skipped, and run-wide expired Copilot review reconciliations', async () => {
  const { ctx, runner, ports, effects, run, clock, find } = fixture('github_managed');
  const malformed = effects.reserve({
    runId: run.id, pieceId: null, kind: 'request_copilot_review', subject: 'bad:0:', generation: 1,
  });
  effects.begin(malformed.id);
  effects.uncertain(malformed.id, 'PROVIDER_ERROR');

  const pendingSubject = copilotReviewSubject(50, 'abc');
  const pendingInput = { pieceId: null, kind: 'request_copilot_review', subject: pendingSubject } as const;
  ports.fault('github.requestCopilotReview', 'refuse', 'PROVIDER_ERROR');
  await runner.perform(ctx, pendingInput, async () => {
    await ports.github.requestCopilotReview({ pullNumber: 50 });
    return 'unused';
  });

  const skippedSubject = copilotReviewSubject(50, 'def');
  const skippedInput = { pieceId: null, kind: 'request_copilot_review', subject: skippedSubject } as const;
  ports.fault('github.requestCopilotReview', 'refuse', 'PROVIDER_ERROR');
  await runner.perform(ctx, skippedInput, async () => {
    await ports.github.requestCopilotReview({ pullNumber: 50 });
    return 'unused';
  });

  const observeSpy = vi.spyOn(ports.github, 'observeCopilotReview')
    .mockResolvedValueOnce({ status: 'pending', headSha: 'abc', providerRef: null })
    .mockResolvedValueOnce({ status: 'retry', reason: 'RATE_LIMITED', retryAfter: 10 })
    .mockResolvedValueOnce({ status: 'skipped', reason: 'UNAVAILABLE' });

  clock.now += RECONCILE_DELAY_MS;
  await expect(runner.settle(ctx)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  expect(observeSpy).toHaveBeenCalledTimes(2);
  expect(find('request_copilot_review', pendingSubject)).toMatchObject({ state: 'confirmed', providerRef: 'pending' });

  clock.now += RECONCILE_DELAY_MS;
  const remaining = await runner.settle(ctx);
  expect(remaining.map((row) => row.subject)).toEqual(['bad:0:', skippedSubject]);
  clock.now += 1_800_000;
  await expect(runner.settle(ctx)).resolves.toEqual([]);
  expect(find('request_copilot_review', 'bad:0:')).toMatchObject({ state: 'failed', problemCode: 'PROVIDER_ERROR' });
  expect(find('request_copilot_review', skippedSubject)).toMatchObject({ state: 'failed', problemCode: 'PROVIDER_ERROR' });
});

it('reconciles push_branch across exact, ahead, identical, behind, diverged, missing, null ancestry, and invalid subjects', async () => {
  const { ctx, runner, ports, store, run, effects, find } = fixture('factory_managed');
  const branch = 'factory/issue-42-abcd1234';
  const sha = 'a1b2c3d4e5f60000000000000000000000000001';
  const newerSha = 'a1b2c3d4e5f60000000000000000000000000002';

  const makeUncertain = (subject: string) => {
    const row = effects.reserve({ runId: run.id, pieceId: null, kind: 'push_branch', subject, generation: 1 });
    const begun = effects.begin(row.id)!;
    effects.uncertain(begun.id, 'PROVIDER_ERROR');
    return effects.find(run.id, 'push_branch', subject)!;
  };

  // 1. Missing remote branch -> absent (released to reserved)
  const missingEffect = makeUncertain(`push:${branch}:${sha}`);
  await expect(runner.reconcile(ctx, missingEffect)).resolves.toBe('absent');
  expect(find('push_branch', `push:${branch}:${sha}`)).toMatchObject({ state: 'reserved', attempts: 1 });

  // 2. Exact remote SHA match -> confirmed
  const exactSubject = `push:${branch}:exactsha`;
  ports.state.branchHeads.set(branch, 'exactsha');
  const exactEffect = makeUncertain(exactSubject);
  await expect(runner.reconcile(ctx, exactEffect)).resolves.toBe('confirmed');
  expect(find('push_branch', exactSubject)).toMatchObject({ state: 'confirmed', providerRef: 'exactsha' });
  expect(store.activity(run.id, 1)).toMatchObject([{ kind: 'effect', label: 'Pushed the run branch', pieceId: null }]);

  // 3. Remote SHA differs: compareAncestry(commitSha, remote.sha) returns ahead / identical / behind / diverged / null
  ports.state.branchHeads.set(branch, newerSha);
  const compareSpy = vi.spyOn(ports.github, 'compareAncestry');

  compareSpy.mockResolvedValueOnce('ahead');
  const aheadEffect = makeUncertain(`push:${branch}:sha-ahead`);
  await expect(runner.reconcile(ctx, aheadEffect)).resolves.toBe('confirmed');
  expect(compareSpy).toHaveBeenLastCalledWith('sha-ahead', newerSha);
  expect(find('push_branch', `push:${branch}:sha-ahead`)).toMatchObject({ state: 'confirmed', providerRef: 'sha-ahead' });

  compareSpy.mockResolvedValueOnce('identical');
  const identicalEffect = makeUncertain(`push:${branch}:sha-identical`);
  await expect(runner.reconcile(ctx, identicalEffect)).resolves.toBe('confirmed');
  expect(find('push_branch', `push:${branch}:sha-identical`)).toMatchObject({ state: 'confirmed', providerRef: 'sha-identical' });

  compareSpy.mockResolvedValueOnce('behind');
  const behindEffect = makeUncertain(`push:${branch}:sha-behind`);
  await expect(runner.reconcile(ctx, behindEffect)).resolves.toBe('absent');
  expect(find('push_branch', `push:${branch}:sha-behind`)).toMatchObject({ state: 'reserved', attempts: 1 });

  compareSpy.mockResolvedValueOnce('diverged');
  const divergedEffect = makeUncertain(`push:${branch}:sha-diverged`);
  await expect(runner.reconcile(ctx, divergedEffect)).resolves.toBe('absent');
  expect(find('push_branch', `push:${branch}:sha-diverged`)).toMatchObject({ state: 'reserved', attempts: 1 });

  // When compareAncestry returns null: absent commit (hasCommit -> false) releases the effect;
  // existing commit (hasCommit -> true) or failing hasCommit stays unknown.
  const hasCommitSpy = vi.spyOn(ports.github, 'hasCommit');
  compareSpy.mockResolvedValueOnce(null);
  hasCommitSpy.mockResolvedValueOnce(false);
  const absentCommit = makeUncertain(`push:${branch}:sha-not-uploaded`);
  await expect(runner.reconcile(ctx, absentCommit)).resolves.toBe('absent');
  expect(hasCommitSpy).toHaveBeenLastCalledWith('sha-not-uploaded');
  expect(find('push_branch', `push:${branch}:sha-not-uploaded`)).toMatchObject({ state: 'reserved', attempts: 1 });

  compareSpy.mockResolvedValueOnce(null);
  hasCommitSpy.mockResolvedValueOnce(true);
  const unknownAncestry = makeUncertain(`push:${branch}:sha-null`);
  await expect(runner.reconcile(ctx, unknownAncestry)).resolves.toBe('unknown');
  expect(hasCommitSpy).toHaveBeenLastCalledWith('sha-null');
  expect(find('push_branch', `push:${branch}:sha-null`)).toMatchObject({ state: 'uncertain' });

  compareSpy.mockResolvedValueOnce(null);
  hasCommitSpy.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
  const probeFailed = makeUncertain(`push:${branch}:sha-probe-error`);
  await expect(runner.reconcile(ctx, probeFailed)).resolves.toBe('unknown');
  expect(find('push_branch', `push:${branch}:sha-probe-error`)).toMatchObject({ state: 'uncertain' });

  // 4. Invalid subjects -> unknown
  for (const badSubject of ['wrong:branch:sha', 'push::sha', `push:${branch}:`, `push:${branch}:sha:extra`]) {
    const badEffect = makeUncertain(badSubject);
    await expect(runner.reconcile(ctx, badEffect)).resolves.toBe('unknown');
  }
});

it('reconciles create_pull when matching PR exists, is absent, or subject is invalid', async () => {
  const { ctx, runner, ports, store, run, effects, find, uncertain, settleLater } = fixture('factory_managed');
  const branch = 'factory/issue-42-abcd1234';
  const subject = `pull:${branch}`;
  const input = { pieceId: null, kind: 'create_pull', subject } as const;
  const act = async () => {
    const created = await ports.github.createPull({
      title: 'Fix pagination', body: 'Summary', head: branch, base: run.defaultBranch, draft: true,
    });
    return String(created.number);
  };

  // Failed before GitHub acted -> absent (released)
  await uncertain('github.createPull', false, input, act);
  await settleLater();
  expect(find('create_pull', subject)).toMatchObject({ state: 'reserved', attempts: 1 });

  // Lost response after GitHub created the PR -> confirmed with PR number
  await uncertain('github.createPull', true, input, act);
  await settleLater();
  expect(find('create_pull', subject)).toMatchObject({ state: 'confirmed', providerRef: '43', attempts: 2 });
  expect(store.activity(run.id, 1)).toMatchObject([{ kind: 'effect', label: 'Opened the pull request', pieceId: null }]);

  // Invalid subjects -> unknown
  for (const badSubject of ['wrong:branch', 'pull:', 'pull:branch:extra']) {
    const row = effects.reserve({ runId: run.id, pieceId: null, kind: 'create_pull', subject: badSubject, generation: 1 });
    effects.begin(row.id);
    effects.uncertain(row.id, 'PROVIDER_ERROR');
    await expect(runner.reconcile(ctx, effects.find(run.id, 'create_pull', badSubject)!)).resolves.toBe('unknown');
  }
});

it('reconciles update_pull_body by checking marker presence and validating subject', async () => {
  const { ctx, runner, ports, store, run, effects, find, uncertain, settleLater } = fixture('factory_managed');
  const created = await ports.github.createPull({
    title: 'Fix pagination', body: 'Initial body', head: 'factory/issue-42-abcd1234', base: 'main', draft: true,
  });
  const hash = 'sha256deadbeef';
  const subject = `pull-body:${created.number}:${hash}`;
  const input = { pieceId: null, kind: 'update_pull_body', subject } as const;
  const act = async () => {
    await ports.github.updatePull(created.number, { body: `Updated body\n\n${marker(run.id, subject)}` });
    return hash;
  };

  // Failed before updating body -> marker absent -> released
  await uncertain('github.updatePull', false, input, act);
  await settleLater();
  expect(find('update_pull_body', subject)).toMatchObject({ state: 'reserved', attempts: 1 });

  // Lost response after updating body with marker -> confirmed with contentHash
  await uncertain('github.updatePull', true, input, act);
  await settleLater();
  expect(find('update_pull_body', subject)).toMatchObject({ state: 'confirmed', providerRef: hash, attempts: 2 });
  expect(store.activity(run.id, 1)).toMatchObject([
    { kind: 'effect', label: 'Updated the pull request description', pieceId: null },
  ]);

  // Missing PR -> absent
  const missingPrSubject = `pull-body:999:${hash}`;
  const missingRow = effects.reserve({ runId: run.id, pieceId: null, kind: 'update_pull_body', subject: missingPrSubject, generation: 1 });
  effects.begin(missingRow.id);
  effects.uncertain(missingRow.id, 'PROVIDER_ERROR');
  await expect(runner.reconcile(ctx, effects.find(run.id, 'update_pull_body', missingPrSubject)!)).resolves.toBe('absent');

  // Invalid subjects -> unknown
  for (const badSubject of ['wrong:43:hash', 'pull-body:0:hash', 'pull-body:-1:hash', 'pull-body:abc:hash', 'pull-body:43:', 'pull-body:43:hash:extra']) {
    const row = effects.reserve({ runId: run.id, pieceId: null, kind: 'update_pull_body', subject: badSubject, generation: 1 });
    effects.begin(row.id);
    effects.uncertain(row.id, 'PROVIDER_ERROR');
    await expect(runner.reconcile(ctx, effects.find(run.id, 'update_pull_body', badSubject)!)).resolves.toBe('unknown');
  }
});

it('rejects perform() and settle() with RunStopping without reserving or dispatching when stepped down, epoch changes, or signal aborts', async () => {
  const f1 = fixture();
  const act1 = vi.fn(f1.postComment);

  // 1. Aborted signal blocks perform() before reserving or calling act()
  const abortedController = new AbortController();
  abortedController.abort();
  await expect(f1.runner.perform({ ...f1.ctx, signal: abortedController.signal }, commentInput, act1))
    .rejects.toBeInstanceOf(RunStopping);
  expect(act1).not.toHaveBeenCalled();
  expect(f1.find('post_comment', 'comment:decision:1')).toBeUndefined();

  // 2. Ownership epoch change blocks perform() before reserving or calling act()
  const f2 = fixture();
  const act2 = vi.fn(f2.postComment);
  f2.store.hydrateMirroredRun({
    run: { ...f2.run, ownershipEpoch: f2.run.ownershipEpoch + 1, ownerDeviceId: 'other-device', ownerDeviceName: 'Other' },
    revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
    conflictStage: null, conflictAttempts: [], effects: [], activity: [],
  });
  await expect(f2.runner.perform(f2.ctx, commentInput, act2)).rejects.toBeInstanceOf(RunStopping);
  expect(act2).not.toHaveBeenCalled();
  expect(f2.find('post_comment', 'comment:decision:1')).toBeUndefined();

  // 3. Stepping down mid-settle lookup throws RunStopping and does not mutate the mirrored run
  const f3 = fixture();
  await f3.uncertain('github.createComment', true, commentInput, f3.postComment);
  f3.clock.now += RECONCILE_DELAY_MS;
  vi.spyOn(f3.ports.github, 'findCommentByMarker').mockImplementationOnce(async () => {
    f3.store.hydrateMirroredRun({
      run: { ...f3.run, ownershipEpoch: f3.run.ownershipEpoch + 1, ownerDeviceId: 'other-device', ownerDeviceName: 'Other' },
      revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
      conflictStage: null, conflictAttempts: [], effects: [], activity: [],
    });
    return { id: '9001' };
  });
  await expect(f3.runner.settle(f3.ctx)).rejects.toBeInstanceOf(RunStopping);
  expect(f3.store.activity(f3.run.id, 10).map((a) => a.label)).not.toContain('Posted a comment');
});
