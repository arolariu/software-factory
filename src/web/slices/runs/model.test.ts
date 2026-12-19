import { expect, it } from 'vitest';
import type { RunDetail } from './control-room-client.js';
import {
  activePieceProgress, buildStations, checkBadgeFamily, costTableRows, groupPullChecks, pendingCopy, pieceChecksText, pieceCreditsText,
  revisionDiff, revisionsOf, roleCostBreakdown, runDestination, runTabUrl, sortSessionsForRun, type Piece, type Revision,
} from './model.js';

const off = { available: false as const, reasonCode: 'ACTION_UNAVAILABLE' };

it('replaces a legacy tab destination without changing scope or keeping the previous evidence anchor', () => {
  const url = new URL('https://example.com/runs/a?repo=r&tab=activity#piece-2');
  expect(runDestination(url)).toBe('pieces');
  expect(runTabUrl(url, 'files')).toBe('/runs/a?repo=r#files');
  expect(runTabUrl(url, 'overview')).toBe('/runs/a?repo=r');
});

const basePiece = (patch: Partial<Piece> = {}): Piece => ({
  id: 'p1', ordinal: 1, title: 'Piece 1', state: 'pending', blocker: null, dependsOn: [],
  label: null, issue: null, pr: null, checks: null, checkCounts: null, round: 0, openFindings: null,
  reviewAttempt: 0, automaticFixesUsed: 0, ownerCycles: 0, acceptedRisk: false, decisionId: null, failedChecks: null,
  review: null, blockerNote: null, note: null, previousPrs: [],
  actions: { retryPiece: off, retryReview: off },
  ...patch,
});

it('uses durable pass costs for the cost table, role cards and pieces', () => {
  const sessions: RunDetail['sessions'] = [
    { id: 'p', sessionId: 'shared', role: 'planner', pieceId: null, model: 'm', state: 'completed', observedAt: null, url: null,
      usage: { source: 'tasks_api', aiCredits: 2, premiumRequests: 1 } },
    { id: 'i', sessionId: 'shared', role: 'implementer', pieceId: 'p1', model: 'm', state: 'completed', observedAt: null, url: null,
      usage: { source: 'tasks_api', aiCredits: 5, premiumRequests: 2 } },
    { id: 'r', sessionId: 'review', role: 'reviewer', pieceId: 'p1', model: 'm', state: 'completed', observedAt: null, url: null, usage: null },
    { id: 'c', sessionId: 'resolve', role: 'resolver', pieceId: null, model: 'm', state: 'completed', observedAt: null, url: null, usage: null },
  ];
  const costs: NonNullable<RunDetail['costs']> = [
    { sessionId: 'p', role: 'planner', pieceId: null, aiCredits: 2, premiumRequests: 1, source: 'tasks_api' },
    { sessionId: 'i', role: 'implementer', pieceId: 'p1', aiCredits: 3, premiumRequests: 1, source: 'tasks_api' },
    { sessionId: 'r', role: 'reviewer', pieceId: 'p1', aiCredits: null, premiumRequests: null, source: null },
    { sessionId: 'c', role: 'resolver', pieceId: null, aiCredits: 1, premiumRequests: null, source: 'sdk' },
  ];
  expect(roleCostBreakdown(sessions, costs)).toMatchObject({
    premiumTotal: 2, rows: [
      { role: 'planner', credits: 2 }, { role: 'implementer', credits: 3 },
      { role: 'reviewer', credits: null }, { role: 'resolver', credits: 1 },
    ],
  });
  expect(roleCostBreakdown(sessions, costs, { aiCredits: 6, premiumRequests: 3, unmeasuredSessions: 1 }))
    .toMatchObject({ premiumTotal: 3 });
  expect(roleCostBreakdown(sessions, costs, { aiCredits: 6, premiumRequests: null, unmeasuredSessions: 1 }))
    .toMatchObject({ premiumTotal: null });
  expect(pieceCreditsText(sessions, 'p1', costs)).toBe('≥ 3');
  expect(costTableRows(sessions, costs).map(({ aiCredits }) => aiCredits)).toEqual([2, 3, null, 1]);
  expect(costTableRows(sessions, []).map(({ aiCredits }) => aiCredits)).toEqual([null, null, null, null]);
  expect(costTableRows(sessions).map(({ aiCredits }) => aiCredits)).toEqual([2, 5, null, null]);
});

const baseDetail = (patch: Partial<RunDetail> = {}): RunDetail => ({
  run: {
    runId: 'r1', workItemKey: '42', title: 'Test', issueUrl: 'https://github.com/o/r/issues/42',
    state: 'planning', workMode: 'github_managed', pieceCounts: {}, liveSessions: 0,
    usage: { measured: null, unmeasuredSessions: 0 }, updatedAt: '2026-12-03T10:00:00.000Z',
  },
  pull: null,
  planner: { model: 'claude-sonnet-5', reasoningEffort: null },
  implementer: { model: 'gpt-5', reasoningEffort: null },
  reviewer: { model: 'claude-sonnet-5', reasoningEffort: null, sameFamily: true },
  conflictStage: null,
  attention: null,
  plan: null,
  previousPlan: null,
  revisionsLeft: 3,
  pieces: [],
  sessions: [],
  actions: { approve: off, requestChanges: off, reject: off, retryPlanning: off, recheck: off, stop: off },
  activity: [],
  observedAt: null,
  ...patch,
});

it('shows the actual review number, two automatic fixes and owner requests separately even while held', () => {
  const piece = basePiece({
    state: 'in_review', decisionId: 'choice', reviewAttempt: 5, automaticFixesUsed: 2, ownerCycles: 1,
    openFindings: 0, failedChecks: 1,
  });
  const item = {
    id: 'decision-choice', decisionId: 'choice', type: 'piece_decision', kind: 'decision', label: '1 failed check',
    detail: 'Piece 1', pieceId: 'p1', pieceOrdinal: 1, since: '2026-12-03T10:00:00.000Z',
    actionLabel: 'Review evidence', externalUrl: null,
  } as const;
  const held = baseDetail({
    run: { ...baseDetail().run, state: 'needs_attention' }, attention: { code: 'PIECE_DECISION_REQUIRED', note: null },
    pendingItems: [item], pieces: [piece],
  });
  const description = 'Review 5 · 2 of 2 automatic fixes used · 1 owner-requested cycle';
  expect(buildStations(held, [], [item])[3]).toMatchObject({ state: 'decision', fact: `piece 1 · ${description}` });
  expect(activePieceProgress([piece], held.run.state).round).toBe(description);
  expect(activePieceProgress([{ ...piece, ownerCycles: 2 }], held.run.state).round).toContain('2 owner-requested cycles');
  expect(pendingCopy(item, null)).toContain('credits');
  expect(pendingCopy({ ...item, type: 'phase_hold', kind: 'action' }, 'Correct the changes on the run branch.'))
    .toContain('Correct the changes');
});

it('distinguishes accepted risk from approval, including checks-only and incomplete reviews', () => {
  const ready = basePiece({
    state: 'ready', review: { verdict: 'approve', findings: [] }, acceptedRisk: true, failedChecks: 1, openFindings: 0,
  });
  const detail = baseDetail({ pieces: [ready], run: { ...baseDetail().run, state: 'ready_for_review' } });
  const review = buildStations(detail, [], [])[3]!;
  expect(review.fact).toBe('Risk accepted on 1 piece');
  expect(review.fact).not.toMatch(/approved/i);
  const alsoAccepted = { ...ready, id: 'p2', ordinal: 2 };
  expect(buildStations({ ...detail, pieces: [ready, alsoAccepted] }, [], [])[3]?.fact).toBe('Risk accepted on 2 pieces');
  const incomplete = basePiece({ state: 'ready', review: { verdict: 'approve', findings: [], truncated: true } });
  expect(buildStations({ ...detail, pieces: [incomplete] }, [], [])[3]?.fact).toContain('incomplete');
});

it('keeps approved reviews in the count when checks time out without calling unknown evidence clean', () => {
  const pending = basePiece({
    state: 'ready', review: { verdict: 'approve', findings: [] }, openFindings: 0, checks: 'pending', failedChecks: null,
  });
  const passed = basePiece({ ...pending, id: 'p2', ordinal: 2, checks: 'passed', failedChecks: 0 });
  const review = (...pieces: Piece[]) => buildStations(baseDetail({
    pieces, run: { ...baseDetail().run, state: 'ready_for_review' },
  }), [], [])[3]!;
  expect(review(pending, passed)).toMatchObject({ state: 'done', fact: '2 of 2 approved · checks pending' });
  expect(review(pending, { ...passed, acceptedRisk: true, checks: 'failed', failedChecks: 1 }).fact)
    .toBe('1 of 2 approved · Risk accepted on 1 piece · checks pending');
  expect(review({ ...pending, openFindings: null }).state).not.toBe('done');
  expect(review({ ...pending, checks: null }).fact).toBe('Review evidence incomplete');
});

it('never counts skipped pieces as delivered or shows work running after a stop', () => {
  const pieces = [basePiece({ state: 'ready' }), basePiece({ id: 'skipped', ordinal: 2, state: 'skipped' })];
  const ready = baseDetail({ run: { ...baseDetail().run, state: 'ready_for_review' }, pieces });
  const [, , build, review] = buildStations(ready, [], []);
  expect(build).toMatchObject({ fact: '1 of 2 ready · 1 skipped' });
  expect(review?.fact).not.toMatch(/all pieces reviewed/i);
  expect(activePieceProgress(pieces, ready.run.state)).toMatchObject({ active: false, label: '1 ready · 1 skipped' });
  const stopped = baseDetail({ run: { ...baseDetail().run, state: 'stopped' } });
  expect(buildStations(stopped, [], []).some((station) => station.state === 'active')).toBe(false);
  expect(buildStations(ready, [], [])[3]?.state).not.toBe('done');
  expect(buildStations(baseDetail({ pieces: [pieces[0]!] }), [], [])[3]?.fact).toBe('No review recorded');
});

it('builds stations across planning, planner waiting, awaiting approval, building, reviewing, ready, and completed', () => {
  // Planning with planner waiting
  const d1 = baseDetail({ attention: { code: 'PLANNER_WAITING', note: null } });
  expect(buildStations(d1, [], []).map((s) => s.state)).toEqual(['decision', 'future', 'future', 'future', 'future', 'future']);

  // Plan v1 without documents, awaiting approval
  const rev1: Revision = {
    revision: 1, summary: 'S', pieces: [], decision: null, feedback: null, documents: null, outsideFiles: null,
    decidedAt: null, createdAt: '2026-12-03T10:00:00.000Z',
  };
  const d2 = baseDetail({ run: { ...baseDetail().run, state: 'awaiting_approval' }, plan: rev1 });
  expect(revisionsOf(d2)).toHaveLength(1);
  expect(revisionsOf(baseDetail())).toEqual([]);
  expect(buildStations(d2, [rev1], []).map((s) => [s.state, s.fact])).toEqual([
    ['done', 'v1'], ['decision', 'waiting on you'], ['future', 'after approval'], ['future', 'after build'],
    ['future', 'after review'], ['future', 'no PR yet'],
  ]);

  // Approved plan, piece implementing with agent_waiting decision
  const approved: Revision = { ...rev1, decision: 'approve' };
  const p1 = basePiece({ state: 'implementing', blocker: 'agent_waiting', round: 1 });
  const d3 = baseDetail({
    run: { ...baseDetail().run, state: 'working' },
    pull: { number: 9, url: 'https://github.com/o/r/pull/9' },
    plan: approved,
    pieces: [p1],
  });
  const pendingDecision = [{
    id: 'q', kind: 'decision' as const, type: 'question' as const, label: 'Question', detail: 'Copilot',
    pieceId: 'p1', pieceOrdinal: 1, since: '2026-12-03T10:00:00.000Z', actionLabel: 'Open', externalUrl: null,
  }];
  expect(buildStations(d3, [approved], pendingDecision).map((s) => s.state))
    .toEqual(['done', 'done', 'decision', 'future', 'future', 'future']);
  expect(buildStations(d3, [approved], []).map((s) => s.state)).toEqual(['done', 'done', 'active', 'future', 'future', 'future']);

  // Piece in review with and without decision
  const d4 = baseDetail({ ...d3, pieces: [basePiece({ state: 'in_review', round: 2 })] });
  expect(buildStations(d4, [approved], pendingDecision).map((s) => s.state))
    .toEqual(['done', 'done', 'future', 'decision', 'future', 'future']);
  expect(buildStations(d4, [approved], []).map((s) => s.state)).toEqual(['done', 'done', 'future', 'active', 'future', 'future']);

  // Ready for review and completed
  const readyPiece = basePiece({ state: 'ready', review: { verdict: 'approve', findings: [] }, openFindings: 0, failedChecks: 0 });
  const d5 = baseDetail({ ...d3, run: { ...d3.run, state: 'ready_for_review' }, pieces: [readyPiece], conflictStage: {
    outcome: 'skipped', attempts: 0, maxAttempts: 3, expectedBaseSha: null, expectedHeadSha: 'abc',
    startedAt: '2026-12-03T10:00:00.000Z', deadlineAt: '2026-12-03T10:30:00.000Z', problemCode: null,
  }, pull: { ...d3.pull!, draft: true } });
  expect(buildStations(d5, [approved], []).map((s) => s.state)).toEqual(['done', 'done', 'done', 'done', 'skipped', 'active']);
  expect(buildStations(d5, [approved], []).find(({ id }) => id === 'merge')?.fact).toBe('PR #9 · draft');
  const d6 = baseDetail({ ...d3, run: { ...d3.run, state: 'completed' }, pieces: [{ ...readyPiece, state: 'merged' }] });
  const completedStations = buildStations(d6, [approved], []);
  expect(completedStations.map((s) => s.state)).toEqual(['done', 'done', 'done', 'done', 'future', 'done']);
  expect(completedStations.find(({ id }) => id === 'resolve_conflicts')?.fact).toBe('Not recorded for this historical run');
  const d6UndefinedConflict = baseDetail({ ...d6, conflictStage: undefined as never });
  expect(buildStations(d6UndefinedConflict, [approved], []).find(({ id }) => id === 'resolve_conflicts')).toMatchObject({
    state: 'future', fact: 'Not recorded for this historical run',
  });
  const dResolvingNoStage = baseDetail({ ...d3, run: { ...d3.run, state: 'resolving_conflicts' }, conflictStage: null });
  expect(buildStations(dResolvingNoStage, [approved], []).find(({ id }) => id === 'resolve_conflicts')).toMatchObject({
    state: 'active', fact: 'Checking mergeability',
  });
});

it('formats checks, piece credits, role cost breakdown, pending copies, diffs, progress, and session sort order', () => {
  expect(pieceChecksText(basePiece({ checks: 'failed', checkCounts: { passed: 2, total: 4 } }))).toEqual({ text: '2/4 · failed', failed: true });
  expect(pieceChecksText(basePiece({ checks: 'passed', checkCounts: { passed: 4, total: 4 } }))).toEqual({ text: '4/4 passed', failed: false });
  expect(pieceChecksText(basePiece({ checks: 'pending', checkCounts: { passed: 2, total: 4 } }))).toEqual({ text: '2/4 · pending', failed: false });
  expect(pieceChecksText(basePiece({ checks: null, checkCounts: { passed: 4, total: 4 } }))).toEqual({ text: '4/4', failed: false });
  expect(pieceChecksText(basePiece({ checks: 'none' }))).toEqual({ text: 'No checks', failed: false });
  expect(pieceChecksText(basePiece({ checks: 'failed' }))).toEqual({ text: 'Checks failed', failed: true });
  expect(pieceChecksText(basePiece({ checks: 'unknown_state' as never }))).toEqual({ text: '—', failed: false });
  expect(pieceChecksText(basePiece({ checks: null }))).toEqual({ text: '—', failed: false });

  expect(groupPullChecks([
    { name: 'ci', status: 'completed', conclusion: 'success', url: 'https://example.com/1' },
    { name: 'ci', status: 'completed', conclusion: 'success', url: null },
  ])).toEqual([{ name: 'ci', status: 'completed', conclusion: 'success', url: 'https://example.com/1', count: 2 }]);
  expect(checkBadgeFamily('pending', null)).toBe('working');
  expect(checkBadgeFamily('completed', null)).toBe('waiting');

  const sessions: RunDetail['sessions'] = [
    { id: 's1', role: 'planner', pieceId: null, model: 'm1', state: 'completed', observedAt: '2026-12-03T09:00:00.000Z', url: null, usage: { source: 'tasks_api', aiCredits: 1.5, premiumRequests: 1 } },
    { id: 's2', role: 'implementer', pieceId: 'p1', model: 'm2', state: 'waiting_for_user', observedAt: '2026-12-03T10:00:00.000Z', url: null, usage: { source: 'tasks_api', aiCredits: 2.5, premiumRequests: null } },
    { id: 's3', role: 'reviewer', pieceId: 'p1', model: 'm3', state: 'in_progress', observedAt: null, url: null, usage: null },
  ];
  expect(pieceCreditsText(sessions, 'p1')).toBe('≥ 2.5');
  expect(pieceCreditsText(sessions, 'missing')).toBe('—');
  expect(roleCostBreakdown(sessions)).toMatchObject({ max: 2.5, premiumTotal: 1 });
  // Cumulative GitHub task usage shared across two rows with the same sessionId counts only the latest observation once
  const sharedTaskSessions: RunDetail['sessions'] = [
    { id: 'r1', sessionId: 'task-shared', role: 'planner', pieceId: null, model: 'm1', state: 'completed', observedAt: '2026-12-03T09:00:00.000Z', url: null, usage: { source: 'tasks_api', aiCredits: 2.0, premiumRequests: 1 } },
    { id: 'r2', sessionId: 'task-shared', role: 'implementer', pieceId: 'p1', model: 'm1', state: 'completed', observedAt: '2026-12-03T10:00:00.000Z', url: null, usage: { source: 'tasks_api', aiCredits: 5.0, premiumRequests: 2 } },
    { id: 'r0', sessionId: 'task-shared', role: 'planner', pieceId: null, model: 'm1', state: 'completed', observedAt: '2026-12-03T08:00:00.000Z', url: null, usage: { source: 'tasks_api', aiCredits: 1.0, premiumRequests: 1 } },
    { id: 'n1', sessionId: 'task-null', role: 'reviewer', pieceId: null, model: 'm1', state: 'completed', observedAt: null, url: null, usage: { source: 'tasks_api', aiCredits: 1.0, premiumRequests: null } },
    { id: 'n2', sessionId: 'task-null', role: 'reviewer', pieceId: null, model: 'm1', state: 'completed', observedAt: null, url: null, usage: { source: 'tasks_api', aiCredits: 1.5, premiumRequests: null } },
  ];
  expect(roleCostBreakdown(sharedTaskSessions)).toMatchObject({
    premiumTotal: 2,
    rows: [
      { role: 'planner', sessions: 2, credits: null },
      { role: 'implementer', sessions: 1, credits: 5 },
      { role: 'reviewer', sessions: 2, credits: 1.5 },
      { role: 'resolver', sessions: 0, credits: null },
    ],
  });
  expect(pieceCreditsText(sharedTaskSessions, 'p1')).toBe('5');
  expect(sortSessionsForRun(sessions).map((s) => s.id)).toEqual(['s2', 's3', 's1']);
  expect(sortSessionsForRun([
    { ...sessions[0]!, id: 'c-null', state: 'completed', observedAt: null },
    { ...sessions[0]!, id: 'c-old', state: 'completed', observedAt: '2026-12-03T08:00:00.000Z' },
    { ...sessions[0]!, id: 'c-new', state: 'completed', observedAt: '2026-12-03T11:00:00.000Z' },
    { ...sessions[0]!, id: 'c-null2', state: 'completed', observedAt: null },
  ]).map((s) => s.id)).toEqual(['c-new', 'c-old', 'c-null', 'c-null2']);

  expect(pendingCopy({
    id: 'a', kind: 'decision', type: 'checks_approval', label: 'Checks', detail: 'Fallback',
    pieceId: null, pieceOrdinal: null, since: '2026-12-03T10:00:00.000Z', actionLabel: 'Review', externalUrl: null,
  }, null)).toContain('Workflow changes');
  expect(pendingCopy({
    id: 'b', kind: 'action', type: 'recheck', label: 'Recovery', detail: 'Fallback',
    pieceId: null, pieceOrdinal: null, since: '2026-12-03T10:00:00.000Z', actionLabel: 'Recheck', externalUrl: null,
  }, 'Custom note')).toBe('Custom note');
  expect(pendingCopy({
    id: 'c', kind: 'action', type: 'recheck', label: 'Recovery', detail: 'Fallback',
    pieceId: null, pieceOrdinal: null, since: '2026-12-03T10:00:00.000Z', actionLabel: 'Recheck', externalUrl: null,
  }, null)).toBe('Fallback');

  const prev: Revision = {
    revision: 1, summary: 'v1', decision: 'request_changes', feedback: 'fix', documents: null, outsideFiles: null,
    decidedAt: null, createdAt: '2026-12-03T09:00:00.000Z',
    pieces: [
      { id: 'p1', title: 'Keep', scope: 'old', acceptanceChecks: [], dependsOn: [] },
      { id: 'p2', title: 'Drop', scope: 'drop', acceptanceChecks: [], dependsOn: [] },
    ],
  };
  const next: Revision = {
    ...prev, revision: 2,
    pieces: [
      { id: 'p1', title: 'Keep', scope: 'new', acceptanceChecks: [], dependsOn: [] },
      { id: 'p3', title: 'Add', scope: 'add', acceptanceChecks: [], dependsOn: ['p1'] },
    ],
  };
  const diff = revisionDiff(prev, next);
  expect(diff.added.map((p) => p.id)).toEqual(['p3']);
  expect(diff.removed.map((p) => p.id)).toEqual(['p2']);
  expect(diff.changed.map((p) => p.id)).toEqual(['p1']);
  // Acceptance check changes alone are detected as changed pieces
  const checksOnly = revisionDiff(prev, {
    ...prev,
    pieces: [
      { ...prev.pieces[0]!, acceptanceChecks: ['New check'] },
      prev.pieces[1]!,
    ],
  });
  expect(checksOnly.changed.map((p) => p.id)).toEqual(['p1']);

  expect(activePieceProgress([], 'planning')).toEqual({ active: false, label: '—', round: '—' });
  expect(activePieceProgress([basePiece({ state: 'ready', ordinal: 1, round: 1 })], 'ready_for_review'))
    .toEqual({ active: false, label: '1 ready', round: '—' });
  const unfinished = [basePiece({ state: 'blocked' }), basePiece({ state: 'in_review', ordinal: 2, round: 1, reviewAttempt: 1 })];
  expect(activePieceProgress(unfinished, 'working'))
    .toEqual({ active: true, label: '2 of 2', round: 'Review 1 · 0 of 2 automatic fixes used · 0 owner-requested cycles' });
  expect(activePieceProgress(unfinished, 'stopped')).toMatchObject({ active: false, round: '—' });
});

it('shows skipped, running, resolved, and failed conflict-stage outcomes', () => {
  const times = { startedAt: '2026-12-03T10:00:00.000Z', deadlineAt: '2026-12-03T10:30:00.000Z' };
  const stage = (outcome: 'skipped' | 'running' | 'resolved' | 'failed', problemCode: string | null = null) => ({
    outcome, attempts: outcome === 'running' ? 2 : 1, maxAttempts: 3, expectedBaseSha: 'base',
    expectedHeadSha: 'head', problemCode, ...times,
  });
  const station = (outcome: 'skipped' | 'running' | 'resolved' | 'failed', problemCode: string | null = null) =>
    buildStations(baseDetail({ conflictStage: stage(outcome, problemCode) }), [], []).find(({ id }) => id === 'resolve_conflicts')!;

  expect(station('skipped')).toMatchObject({ state: 'skipped', fact: 'Skipped · no conflicts' });
  expect(station('running')).toMatchObject({ state: 'active', fact: 'Running · attempt 2 of 3' });
  expect(station('resolved')).toMatchObject({ state: 'done', fact: 'Resolved' });
  expect(station('failed', 'CONFLICT_CHECKS_FAILED')).toMatchObject({ state: 'failed', fact: 'Conflict resolution failed' });
  const completed = baseDetail({ run: { ...baseDetail().run, state: 'completed' }, conflictStage: stage('failed') });
  expect(buildStations(completed, [], []).find(({ id }) => id === 'resolve_conflicts')?.state).toBe('failed');
});

it('includes resolver usage in the role breakdown', () => {
  const sessions: RunDetail['sessions'] = [{
    id: 'resolver-1', sessionId: 'task-1', role: 'resolver', pieceId: null, model: 'auto',
    state: 'completed', observedAt: '2026-12-03T10:00:00.000Z', url: null,
    usage: { source: 'tasks_api', aiCredits: 2.5, premiumRequests: 1 },
  }];
  expect(roleCostBreakdown(sessions).rows.at(-1)).toMatchObject({
    role: 'resolver', label: 'Resolver', sessions: 1, credits: 2.5,
  });
});

it('describes live PR mergeability and reflects live checks on the Merge station', async () => {
  const { availableDocs, livePullDocText, mergeabilityText, mergeHeadSha, mergeSummaryText, pullDiffStats } = await import('./model.js');
  expect(mergeabilityText({ draft: true, merged: false, mergeable: true, mergeableState: 'draft' })).toBe('Draft PR');
  expect(mergeabilityText({ draft: false, merged: true, mergeable: null, mergeableState: null })).toBe('Merged');
  expect(mergeabilityText({ draft: false, merged: false, mergeable: false, mergeableState: 'dirty' })).toBe('Merge conflicts');
  expect(mergeabilityText({ draft: false, merged: false, mergeable: true, mergeableState: 'clean' })).toBe('Ready to merge');
  expect(mergeabilityText({ draft: false, merged: false, mergeable: true, mergeableState: 'blocked' })).toBe('Blocked by repo rules');
  expect(mergeabilityText({ draft: false, merged: false, mergeable: true, mergeableState: 'unstable' })).toBe('Checks failing');
  expect(mergeabilityText({ draft: false, merged: false, mergeable: null, mergeableState: 'unknown' })).toBe('Checking mergeability…');

  const samplePull = {
    number: 33, url: 'https://github.com/contoso/catalog-api/pull/33', title: 'Add plan', state: 'open' as const,
    draft: false, merged: false, mergeable: true, mergeableState: 'clean', headRef: 'copilot/issue-32',
    baseRef: 'main', headSha: 'abc1234', additions: 10, deletions: 2, changedFiles: 2, files: [], filesComplete: true,
    checks: { passed: 4, failed: 0, pending: 0, total: 4, items: [] }, documents: { plan: 'P', adr: 'A' },
  };
  expect(mergeSummaryText(samplePull)).toBe('Ready to merge · 4/4 checks passed.');
  const mixedPull = { ...samplePull, checks: { passed: 2, failed: 0, pending: 0, total: 4, items: [
    { name: 'optional', status: 'completed', conclusion: 'skipped', url: null },
    { name: 'analysis', status: 'completed', conclusion: 'neutral', url: null },
    ...['build', 'test'].map((name) => ({ name, status: 'completed', conclusion: 'success', url: null })),
  ] } };
  expect(mergeSummaryText(mixedPull)).toContain('2/4 checks passed · 2 skipped or neutral');
  expect(mergeSummaryText({ ...samplePull, draft: true, checks: { passed: 0, failed: 0, pending: 0, total: 0, items: [] } }))
    .toBe('Draft PR · No checks reported · Will mark ready for review before merging.');
  expect(livePullDocText(samplePull, 'plan')).toBe('P');
  expect(livePullDocText(samplePull, 'adr')).toBe('A');
  expect(availableDocs(samplePull)).toEqual(['plan', 'adr']);
  expect(availableDocs({ ...samplePull, documents: { plan: null, adr: null } })).toEqual([]);
  expect(livePullDocText({ ...samplePull, documents: { plan: null, adr: 'A' } }, 'plan')).toBe('A');
  expect(livePullDocText({ ...samplePull, documents: { plan: null, adr: null } }, 'plan')).toBe('');
  expect(pullDiffStats(samplePull)).toBe('+10 −2 · 2 files');
  expect(pullDiffStats({ ...samplePull, changedFiles: null, files: [{ path: 'a.ts', previousPath: null }] })).toBe('+10 −2 · 1 file');
  expect(pullDiffStats({ ...samplePull, additions: null })).toBeNull();

  const ready = baseDetail({
    run: { ...baseDetail().run, state: 'ready_for_review' },
    pull: { number: 33, url: 'https://github.com/contoso/catalog-api/pull/33' },
  });
  expect(mergeHeadSha(ready, samplePull)).toBe('abc1234');
  expect(mergeHeadSha(ready, null)).toBe('');
  const local = baseDetail({ ...ready, localGit: { targetRef: 'main', checkpointPending: false },
    ownership: { syncMode: 'owned', deviceId: 'local', deviceName: 'Factory', epoch: 1 },
    conflictStage: { outcome: 'skipped', attempts: 0, maxAttempts: 3, expectedHeadSha: 'abc1234', expectedBaseSha: 'base',
      problemCode: null, startedAt: ready.run.updatedAt, deadlineAt: ready.run.updatedAt } });
  const reviewed = { ...samplePull, baseSha: 'base' };
  expect(mergeHeadSha(local, reviewed)).toBe('abc1234');
  for (const changed of [{ baseRef: 'elsewhere' }, { headSha: 'moved' }, { baseSha: 'moved' }, { filesComplete: false },
    { mergeable: false }, { state: 'closed' as const, merged: true }]) {
    expect(mergeHeadSha(local, { ...reviewed, ...changed })).toBe('');
  }
  expect(mergeHeadSha({ ...local, localGit: { targetRef: 'main', checkpointPending: true } }, reviewed)).toBe('');
  expect(mergeHeadSha({ ...ready, plan: { revision: 1, summary: 'S', pieces: [], decision: null, feedback: null, documents: { headSha: 'def5678', plan: 'https://example.com/p', adr: 'https://example.com/a' }, outsideFiles: 0 } }, null)).toBe('');
  expect(buildStations(ready, [], [], mixedPull).at(-1)?.fact).toBe('PR #33 · 2/4 checks passed · 2 skipped or neutral');
  expect(buildStations(ready, [], [], samplePull).at(-1)?.fact).toBe('PR #33 · 4/4 checks passed');
});
