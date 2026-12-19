import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import PiecesBar from './components/PiecesBar.svelte';
import {
  conflictStageLabel, formatCreditsCompact, isRunTerminal, pendingFamily, pendingQueue, pullStatusChip, runPendingHref,
  resolvePullRequestRun, runProgressRank, scopeOverview, stageLabel, stageOccupancy, timeRangeLabel, timeRanges,
  type ControlRoomRun, type RunsOverview, type TimeRange,
} from './control-room-client.js';

let target: HTMLDivElement;
let instance: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  vi.unstubAllGlobals();
  target.remove();
});

const makeRun = (patch: Partial<ControlRoomRun> = {}): ControlRoomRun => ({
  runId: 'run-1', connectionId: 'c1', repoId: 'r1', repoName: 'org/catalog-api', workItemKey: '42',
  title: 'Fix pagination', issueUrl: 'https://github.com/org/catalog-api/issues/42',
  state: 'working', workMode: 'github_managed', stage: 'build', attention: null, pendingItems: [],
  pull: { number: 84, url: 'https://github.com/org/catalog-api/pull/84', status: 'draft' },
  pieces: [
    { id: 'p1', ordinal: 1, title: 'Codec', state: 'ready', blocker: null, checks: 'passed', checkCounts: { passed: 4, total: 4 }, round: 1, openFindings: 0,
      reviewAttempt: 1, automaticFixesUsed: 0, ownerCycles: 0, acceptedRisk: false, decisionId: null, failedChecks: 0 },
    { id: 'p2', ordinal: 2, title: 'UI', state: 'implementing', blocker: null, checks: 'pending', checkCounts: null, round: 0, openFindings: null,
      reviewAttempt: 0, automaticFixesUsed: 0, ownerCycles: 0, acceptedRisk: false, decisionId: null, failedChecks: null },
  ],
  liveSessions: 1, plannerModel: 'claude-sonnet-5',
  usage: { measured: 4.2, unmeasuredSessions: 1, premiumRequests: 1 },
  hasFailedChecks: false, usedAllReviewRounds: false, planRevisions: 1,
  createdAt: '2026-12-02T10:00:00.000Z', updatedAt: '2026-12-03T10:00:00.000Z',
  ...patch,
});

it('keeps piece decisions and scope holds on the originating run, not a provider URL or a closed or mirrored queue', () => {
  const decision = {
    id: 'decision-choice:1', kind: 'decision', type: 'piece_decision', decisionId: 'choice:1', label: '1 finding',
    detail: 'Review 5', pieceId: 'p1', pieceOrdinal: 1, since: '2026-12-03T10:00:00.000Z',
    actionLabel: 'Review evidence', externalUrl: 'https://example.com/ignore',
  } as const;
  const hold = { ...decision, id: 'phase-h', type: 'phase_hold', kind: 'action', holdId: 'h' } as const;
  const run = makeRun({ runId: 'run:1', state: 'needs_attention', stage: 'held', pendingItems: [decision] });
  const other = makeRun({ runId: 'other', state: 'needs_attention', stage: 'held', pendingItems: [hold] });
  expect(pendingQueue([other, run]).map(({ item, href, external }) => [item.type, href, external])).toEqual([
    ['piece_decision', '/runs/run%3A1#pending-decision-choice%3A1', false],
    ['phase_hold', '/runs/other#pending-phase-h', false],
  ]);
  expect(pendingQueue([
    { ...run, state: 'stopped' }, { ...other, state: 'stopping' },
    { ...run, ownership: { syncMode: 'mirrored', epoch: 2, deviceId: null, deviceName: null } },
  ])).toEqual([]);
});

it('does not advance a hold or call a stopped run merged', () => {
  const counts = stageOccupancy([
    makeRun({ stage: 'held' }), makeRun({ stage: 'review' }), makeRun({ state: 'stopped', stage: 'done' }),
  ]);
  expect(counts.get('held')).toBe(1);
  expect(counts.get('review')).toBe(1);
  expect(counts.get('build')).toBe(0);
  expect(counts.get('merge')).toBe(0);
  expect(counts.has('done')).toBe(false);
});

it('formats credits, stages, pull status chips, pending families, and progress ranks honestly', () => {
  expect(formatCreditsCompact({ measured: null, unmeasuredSessions: 2 })).toBe('—');
  expect(formatCreditsCompact({ measured: 12.5, unmeasuredSessions: 0 })).toBe('12.5');
  expect(formatCreditsCompact({ measured: 12.5, unmeasuredSessions: 1 })).toBe('≥ 12.5');
  expect(formatCreditsCompact({ measured: 12.599, unmeasuredSessions: 1 })).toBe('≥ 12.59');
  expect(stageLabel('review')).toBe('Reviewing');
  expect(stageLabel('resolve_conflicts')).toBe('Resolving conflicts');
  expect(stageLabel('unknown_stage')).toBe('Unknown');
  expect(timeRangeLabel('1h')).toBe('Last 1 hour');
  expect(timeRangeLabel('10y')).toBe('Last 10 years');
  expect(timeRangeLabel('bad' as TimeRange)).toBe('Last 7 days');
  expect(timeRanges.map(({ id }) => id)).toEqual([
    '1h', '3h', '6h', '24h', '3d', '7d', '14d', '30d', '3m', '6m', '1y', '3y', '10y',
  ]);
  expect(pullStatusChip('ready')).toBe('ready');
  expect(pullStatusChip('other')).toBe('other');
  expect(conflictStageLabel(null)).toBeNull();
  expect(conflictStageLabel(undefined)).toBeNull();
  expect(conflictStageLabel({
    outcome: 'skipped', attempts: 0, maxAttempts: 3, expectedBaseSha: null, expectedHeadSha: 'head',
    startedAt: '2026-12-03T10:00:00.000Z', deadlineAt: '2026-12-03T10:30:00.000Z', problemCode: null,
  })).toBe('Conflicts skipped');
  expect(conflictStageLabel({
    outcome: 'resolved', attempts: 1, maxAttempts: 3, expectedBaseSha: 'base', expectedHeadSha: 'head',
    startedAt: '2026-12-03T10:00:00.000Z', deadlineAt: '2026-12-03T10:30:00.000Z', problemCode: null,
  })).toBe('Conflicts resolved');
  expect(conflictStageLabel({
    outcome: 'failed', attempts: 3, maxAttempts: 3, expectedBaseSha: 'base', expectedHeadSha: 'head',
    startedAt: '2026-12-03T10:00:00.000Z', deadlineAt: '2026-12-03T10:30:00.000Z', problemCode: 'CONFLICT_CHECKS_FAILED',
  })).toBe('Conflict resolution failed');
  expect(conflictStageLabel({
    outcome: 'running', attempts: 2, maxAttempts: 3, expectedBaseSha: 'base', expectedHeadSha: 'head',
    startedAt: '2026-12-03T10:00:00.000Z', deadlineAt: '2026-12-03T10:30:00.000Z', problemCode: null,
  })).toBe('Resolving conflicts · attempt 2 of 3');
  expect(pendingFamily('decision')).toBe('decision');
  expect(pendingFamily('action')).toBe('action');
  expect(isRunTerminal('completed')).toBe(true);
  expect(isRunTerminal('working')).toBe(false);

  expect(runProgressRank(makeRun({ state: 'ready_for_review' }))).toBe(500);
  expect(runProgressRank(makeRun({ state: 'resolving_conflicts', stage: 'resolve_conflicts' }))).toBe(450);
  expect(runProgressRank(makeRun({ state: 'awaiting_approval', pieces: [] }))).toBe(150);
  expect(runProgressRank(makeRun({ state: 'planning', pieces: [] }))).toBe(50);
  expect(runProgressRank(makeRun({ state: 'needs_auth', pieces: [] }))).toBe(100);
});

it('resolves pull requests to the newest same-connection run by URL, number, and state', () => {
  const pull = { key: '84', url: 'https://github.com/org/catalog-api/pull/84/' };
  const older = makeRun({
    runId: 'run-old',
    state: 'completed',
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-02T10:00:00.000Z',
  });
  const newerUrl = makeRun({
    runId: 'run-new-url',
    createdAt: '2026-12-03T10:00:00.000Z',
    updatedAt: '2026-12-03T11:00:00.000Z',
  });
  const newestByNumber = makeRun({
    runId: 'run-new-number',
    pull: { number: 84, url: 'https://github.com/org/catalog-api/pull/84/files', status: 'draft' },
    createdAt: '2026-12-04T10:00:00.000Z',
  });
  const otherConnection = makeRun({
    runId: 'run-other-connection',
    connectionId: 'c2',
    createdAt: '2026-12-05T10:00:00.000Z',
  });

  expect(resolvePullRequestRun('c1', pull, [older, newerUrl, newestByNumber, otherConnection])?.runId).toBe('run-new-number');
  expect(resolvePullRequestRun('c1', pull, [older])?.runId).toBe('run-old');
  expect(resolvePullRequestRun('c1', { ...pull, url: 'https://github.com/org/catalog-api/pull/85' }, [older, newestByNumber])?.runId)
    .toBe('run-new-number');
  expect(resolvePullRequestRun('c1', pull, [{ ...newerUrl, pull: null }, newestByNumber])?.runId).toBe('run-new-number');
  expect(resolvePullRequestRun('c1', { key: '999', url: 'https://github.com/org/catalog-api/pull/999' }, [older])).toBeNull();
});

it('breaks equal pull-request run timestamps deterministically', () => {
  const pull = { key: '84', url: 'https://github.com/org/catalog-api/pull/84' };
  const sameDates = makeRun({ createdAt: '2026-12-03T10:00:00.000Z', updatedAt: '2026-12-04T10:00:00.000Z' });
  const lexicalWinner = { ...sameDates, runId: 'run-z' };
  const updatedWinner = { ...sameDates, runId: 'run-a', updatedAt: '2026-12-05T10:00:00.000Z' };

  expect(resolvePullRequestRun('c1', pull, [
    sameDates,
    lexicalWinner,
    updatedWinner,
  ])?.runId).toBe('run-a');
  expect(resolvePullRequestRun('c1', pull, [
    { ...sameDates, runId: 'run-a' },
    lexicalWinner,
  ])?.runId).toBe('run-z');
});

it('builds pending queues sorted decisions-first and computes scoped overview totals', async () => {
  const decisionItem = {
    id: 'plan', kind: 'decision' as const, type: 'plan_approval' as const, label: 'Plan approval',
    detail: 'Plan v1 · 2 pieces', pieceId: null, pieceOrdinal: null, since: '2026-12-03T09:00:00.000Z',
    actionLabel: 'Review plan', externalUrl: null,
  };
  const actionItem = {
    id: 'run-recovery', kind: 'action' as const, type: 'recheck' as const, label: 'Recovery',
    detail: 'Mention unconfirmed', pieceId: null, pieceOrdinal: null, since: '2026-12-03T08:00:00.000Z',
    actionLabel: 'Recheck', externalUrl: null,
  };
  const extItem = {
    ...decisionItem, id: 'q', type: 'question' as const, label: 'Question',
    actionLabel: 'Open in GitHub', externalUrl: 'https://github.com/org/catalog-api/pull/84',
  };
  const r1 = makeRun({ runId: 'r1', repoId: 'repo-1', pendingItems: [actionItem, decisionItem] });
  const r2 = makeRun({ runId: 'r2', repoId: 'repo-2', state: 'completed', usage: { measured: 6.4, unmeasuredSessions: 0, premiumRequests: 2 } });
  const r3 = makeRun({ runId: 'r3', repoId: 'repo-2', pendingItems: [extItem] });

  expect(runPendingHref(r1, decisionItem)).toEqual({ href: '/runs/r1#pending-plan', external: false });
  expect(runPendingHref(r3, extItem)).toEqual({ href: 'https://github.com/org/catalog-api/pull/84', external: true });
  expect(runPendingHref(r1, { ...actionItem, type: 'runs_disabled' })).toEqual({ href: '/settings/factory', external: false });
  expect(runPendingHref(r1, { ...actionItem, type: 'reconnect' })).toEqual({ href: '/settings/repository', external: false });

  const queue = pendingQueue([r1, r3]);
  expect(queue.map((e) => e.item.kind)).toEqual(['decision', 'decision', 'action']);

  const overview: RunsOverview = {
    days: 7,
    repositories: [{ id: 'repo-1', connectionId: 'c1', name: 'org/catalog-api', provider: 'github' }],
    unchecked: [],
    runs: [r1, r2, r3],
    summary: {
      runsInFlight: 2, activeSessions: 2, needsYouRuns: 2, needsYouHasDecision: true, oldestWaitAt: actionItem.since,
      prsOpened: 3, prsMerged: 1, prsClosedUnmerged: 0,
      credits: { measured: 14.8, unmeasuredSessions: 2, premiumRequests: 4 },
      medianCreditsPerMergedPr: { value: 6.4, sampleSize: 1 },
      dailyCredits: [], dailyRunsInFlight: [], models: [],
      friction: { usedAllReviewRounds: 0, failedChecks: 0, agentQuestions: 0, planRevisionsRequested: 0, strayChanges: 0, retries: 0 },
    },
  };
  expect(scopeOverview(overview, null).otherNeedsYouRuns).toBe(0);
  const narrowed = scopeOverview(overview, 'repo-1');
  expect(narrowed.runs).toHaveLength(1);
  expect(narrowed.otherNeedsYouRuns).toBe(1);
  expect(narrowed.otherNeedsYouHasDecision).toBe(true);
  expect(narrowed.summary).toBe(overview.summary);

  const fetchedUrls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    fetchedUrls.push(url);
    return Response.json(overview);
  }));
  const { readRunsOverview } = await import('./control-room-client.js');
  const { mergeReasonText, reasonText } = await import('./labels.js');
  await readRunsOverview('7d', new AbortController().signal, 'repo-1');
  expect(fetchedUrls).toEqual(['/api/runs?range=7d&repoId=repo-1']);
  expect(mergeReasonText('ACCESS_DENIED')).toContain('pull_requests: write');
  expect(mergeReasonText('INVALID_REQUEST')).toContain('branch protection');
  expect(mergeReasonText('PULL_HEAD_CHANGED')).toBe(reasonText('PULL_HEAD_CHANGED'));
  expect(runPendingHref(r1, { ...actionItem, type: 'runs_disabled' })).toEqual({ href: '/settings/factory', external: false });
  expect(runPendingHref(r1, { ...actionItem, type: 'reconnect' })).toEqual({ href: '/settings/repository', external: false });
  expect(runPendingHref(r1, extItem)).toEqual({ href: extItem.externalUrl, external: true });
});

it('renders PiecesBar segments for all piece states and an accessible empty state', async () => {
  instance = mount(PiecesBar, { target, props: { pieces: [] } });
  await expect.element(page.getByText('—')).toBeVisible();
  await unmount(instance);

  instance = mount(PiecesBar, {
    target,
    props: {
      pieces: [
        { id: 'p1', ordinal: 1, title: 'One', state: 'merged', blocker: null },
        { id: 'p2', ordinal: 2, title: 'Two', state: 'ready', blocker: null },
        { id: 'p3', ordinal: 3, title: 'Three', state: 'implementing', blocker: null },
        { id: 'p4', ordinal: 4, title: 'Four', state: 'implementing', blocker: 'agent_waiting' },
        { id: 'p5', ordinal: 5, title: 'Five', state: 'failed', blocker: 'implementer_failed' },
        { id: 'p6', ordinal: 6, title: 'Six', state: 'needs_recovery', blocker: 'effect_uncertain' },
        { id: 'p7', ordinal: 7, title: 'Seven', state: 'pending', blocker: null },
      ].map((piece) => ({ ...piece, reviewAttempt: 0, automaticFixesUsed: 0, ownerCycles: 0 })),
    },
  });
  await expect.element(page.getByText('2/7')).toBeVisible();
  const tones = [...target.querySelectorAll('.seg')].map((el) => el.getAttribute('data-tone'));
  expect(tones).toEqual(['merged', 'ready', 'working', 'decision', 'failed', 'action', 'waiting']);
});
