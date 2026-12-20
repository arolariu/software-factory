import { vi } from 'vitest';
import { page } from 'vitest/browser';
import { DISPLAY_KEYS } from '../../shell/constants.js';
import { preferences } from '../../shell/ui/preferences.svelte.js';
import type { RunDetail } from './control-room-client.js';

const initialWidth = window.innerWidth, initialHeight = window.innerHeight;
export const ok = { available: true as const };

export const off = { available: false as const, reasonCode: 'ACTION_UNAVAILABLE' };

export function makeRunDetail(): RunDetail {
  return {
    run: {
      runId: 'run-43', workItemKey: '43', title: 'Retry stalled imports',
      issueUrl: 'https://github.com/contoso/catalog-api/issues/43',
      state: 'awaiting_approval', workMode: 'github_managed', pieceCounts: { ready: 1, implementing: 1 },
      liveSessions: 1, usage: { measured: 9.8, unmeasuredSessions: 1 }, updatedAt: '2026-12-03T12:00:00.000Z',
    },
    pull: { number: 84, url: 'https://github.com/contoso/catalog-api/pull/84' },
    meta: {
      connectionId: 'c1', repoId: 'r1', repoName: 'contoso/catalog-api', startedBy: 'alice',
      createdAt: '2026-12-03T10:00:00.000Z',
    },
    planner: { model: 'claude-sonnet-5', reasoningEffort: 'medium' },
    implementer: { model: 'gpt-5', reasoningEffort: null },
    reviewer: { model: 'claude-sonnet-5', reasoningEffort: null, sameFamily: true },
    conflictStage: null,
    attention: null,
    pendingItems: [{
      id: 'plan', kind: 'decision', type: 'plan_approval', label: 'Plan approval',
      detail: 'Plan v2 · 2 pieces', pieceId: null, pieceOrdinal: null,
      since: '2026-12-03T11:30:00.000Z', actionLabel: 'Review plan', externalUrl: null,
    }],
    plan: {
      revision: 2, summary: 'Split retry scheduler and telemetry.',
      pieces: [
        { id: 'p1', title: 'Stable retry scheduling', scope: 'scheduler loop', acceptanceChecks: ['handles backoff'], dependsOn: [] },
        { id: 'p2', title: 'Timeout telemetry', scope: 'metrics export', acceptanceChecks: ['logs latency'], dependsOn: ['p1'] },
      ],
      decision: null, feedback: null,
      documents: {
        headSha: 'a41c9e2123456',
        plan: 'https://github.com/contoso/catalog-api/blob/a41c9e2/docs/plans/issue-43/plan.md',
        adr: 'https://github.com/contoso/catalog-api/blob/a41c9e2/docs/plans/issue-43/adr.md',
      },
      outsideFiles: 1,
    },
    previousPlan: null,
    revisions: [
      {
        revision: 1, summary: 'Initial plan.',
        pieces: [{ id: 'p1', title: 'Retry scheduling', scope: 'old scope', acceptanceChecks: [], dependsOn: [] }],
        decision: 'request_changes', feedback: 'Add telemetry piece', documents: null, outsideFiles: null,
        decidedAt: '2026-12-03T10:45:00.000Z', createdAt: '2026-12-03T10:15:00.000Z',
      },
      {
        revision: 2, summary: 'Split retry scheduler and telemetry.',
        pieces: [
          { id: 'p1', title: 'Stable retry scheduling', scope: 'scheduler loop', acceptanceChecks: ['handles backoff'], dependsOn: [] },
          { id: 'p2', title: 'Timeout telemetry', scope: 'metrics export', acceptanceChecks: ['logs latency'], dependsOn: ['p1'] },
        ],
        decision: null, feedback: null,
        documents: {
          headSha: 'a41c9e2123456',
          plan: 'https://github.com/contoso/catalog-api/blob/a41c9e2/docs/plans/issue-43/plan.md',
          adr: 'https://github.com/contoso/catalog-api/blob/a41c9e2/docs/plans/issue-43/adr.md',
        },
        outsideFiles: 1,
        decidedAt: null, createdAt: '2026-12-03T11:30:00.000Z',
      },
    ],
    revisionsLeft: 1,
    pieces: [
      {
        id: 'p1', ordinal: 1, title: 'Stable retry scheduling', state: 'ready', blocker: null, dependsOn: [],
        label: null, issue: null, pr: null, checks: 'passed', checkCounts: { passed: 6, total: 6 },
        round: 1, openFindings: 0,
        review: { verdict: 'approve', findings: [{ severity: 'low', path: 'src/retry.ts', line: 12, summary: 'Clean helper' }] },
        blockerNote: null, note: 'The plan documents changed after approval.', previousPrs: [],
        actions: { retryPiece: off, retryReview: off },
      },
      {
        id: 'p2', ordinal: 2, title: 'Timeout telemetry', state: 'failed', blocker: 'implementer_failed', dependsOn: ['p1'],
        label: 'The implementer failed', issue: null, pr: null, checks: 'failed', checkCounts: { passed: 3, total: 4 },
        round: 1, openFindings: 1, review: null, blockerNote: 'Session timed out', note: null, previousPrs: [],
        actions: { retryPiece: ok, retryReview: off },
      },
    ],
    sessions: [
      {
        id: 's1', role: 'planner', pieceId: null, model: 'claude-sonnet-5', state: 'completed',
        observedAt: '2026-12-03T11:30:00.000Z', url: 'https://github.com/contoso/catalog-api/tasks/1',
        usage: { source: 'tasks_api', aiCredits: 1.2, premiumRequests: 1 },
      },
      {
        id: 's2', role: 'implementer', pieceId: 'p1', model: 'gpt-5', state: 'in_progress',
        observedAt: '2026-12-03T11:55:00.000Z', url: null, usage: null,
      },
    ],
    actions: { approve: ok, requestChanges: ok, reject: ok, retryPlanning: off, recheck: off, stop: ok },
    activity: [
      { at: '2026-12-03T11:55:00.000Z', kind: 'state', label: 'Working', pieceId: 'p1' },
      { at: '2026-12-03T11:30:00.000Z', kind: 'note', label: 'Plan v2 ready', pieceId: null },
    ],
    observedAt: '2026-12-03T11:55:00.000Z',
  };
}

export async function resetRunDetail(target: HTMLElement, originalUrl: string): Promise<void> {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  history.replaceState(null, '', originalUrl);
  preferences.setRunFiles({ diff: true, numbers: true, wrap: false, flat: false });
  preferences.setMergeMethod('r1', 'squash');
  localStorage.removeItem(DISPLAY_KEYS.files);
  localStorage.removeItem(DISPLAY_KEYS.merge);
  target.remove();
  if (window.innerWidth !== initialWidth || window.innerHeight !== initialHeight) {
    await page.viewport(initialWidth, initialHeight);
  }
}
