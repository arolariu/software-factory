import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { RunDetailDto } from '../../../../shared/slices/runs/schemas.js';
import ConflictRecovery from './ConflictRecovery.svelte';

type Detail = RunDetailDto;
type Attempt = NonNullable<Detail['conflictAttempts']>[number];

let target: HTMLDivElement;
let instance: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  target.remove();
});

const ok = { available: true as const };
const off = { available: false as const, reasonCode: 'ACTION_UNAVAILABLE' };

function makeDetail(patch: Partial<Detail> = {}, run: Partial<Detail['run']> = {}): Detail {
  return {
    run: {
      runId: 'run-1', workItemKey: '42', title: 'Resolve merge conflicts',
      issueUrl: 'https://github.com/contoso/repo/issues/42',
      state: 'needs_attention', workMode: 'github_managed', pieceCounts: {},
      liveSessions: 0, usage: { measured: 1, unmeasuredSessions: 0 },
      updatedAt: '2026-12-03T12:00:00.000Z', ...run,
    },
    pull: { number: 84, url: 'https://github.com/contoso/repo/pull/84' },
    planner: { model: 'claude-sonnet-5', reasoningEffort: null },
    implementer: { model: 'gpt-5', reasoningEffort: null },
    reviewer: { model: 'claude-sonnet-5', reasoningEffort: null, sameFamily: true },
    attention: { code: 'CONFLICT_RESOLUTION_FAILED', note: null },
    plan: null, previousPlan: null, revisionsLeft: 1, pieces: [], sessions: [],
    actions: { approve: off, requestChanges: off, reject: off, retryPlanning: off, recheck: off, stop: ok, retryConflicts: ok },
    activity: [], observedAt: '2026-12-03T12:00:00.000Z',
    ...patch,
  };
}

function makeAttempt(patch: Partial<Attempt> = {}): Attempt {
  return {
    attempt: 1, trigger: 'automatic', guidance: null, mergerModel: 'gpt-5', observedModel: null,
    expectedBaseSha: 'base', expectedHeadSha: 'head', state: 'running', outcome: null,
    problemCode: null, problemNote: null,
    createdAt: '2026-12-03T11:00:00.000Z', updatedAt: '2026-12-03T11:00:00.000Z',
    ...patch,
  };
}

it('shows fallback attention copy, cancels edits, and submits trimmed guidance', async () => {
  const onretry = vi.fn((_guidance: string, accepted: () => void) => accepted());
  instance = mount(ConflictRecovery, {
    target,
    props: { detail: makeDetail(), busy: false, pending: false, onretry },
  });

  await expect.element(page.getByText('Conflict resolution did not finish. You can re-launch it with additional instructions.')).toBeVisible();
  await page.getByRole('button', { name: 'Re-launch with instructions' }).click();
  const textarea = page.getByLabelText(/Additional context for Copilot/);
  await textarea.fill('Discard draft');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(page.getByRole('button', { name: 'Re-launch with instructions' })).toBeVisible();

  await page.getByRole('button', { name: 'Re-launch with instructions' }).click();
  await expect.element(textarea).toHaveValue('');
  await textarea.fill('  Prefer main branch imports  ');
  await page.getByRole('button', { name: 'Re-launch conflict resolution' }).click();
  expect(onretry).toHaveBeenCalledWith('Prefer main branch imports', expect.any(Function));
  await expect.element(page.getByRole('button', { name: 'Re-launch with instructions' })).toBeVisible();
});

it('never offers a pending retry on a read-only mirror', async () => {
  instance = mount(ConflictRecovery, { target, props: { detail: makeDetail(), busy: false, pending: true, readonly: true, onretry: vi.fn() } });
  expect(target.querySelector('form')).toBeNull();
});

it('allows retrying an unconfirmed pending request even when unavailable, and ignores submits while busy', async () => {
  const onretry = vi.fn();
  const unavailableDetail = makeDetail({
    run: {
      runId: 'run-1', workItemKey: '42', title: 'Resolve merge conflicts',
      issueUrl: 'https://github.com/contoso/repo/issues/42',
      state: 'working', workMode: 'github_managed', pieceCounts: {},
      liveSessions: 0, usage: { measured: 1, unmeasuredSessions: 0 },
      updatedAt: '2026-12-03T12:00:00.000Z',
    },
    attention: null,
    actions: { approve: off, requestChanges: off, reject: off, retryPlanning: off, recheck: off, stop: ok, retryConflicts: off },
  });

  instance = mount(ConflictRecovery, {
    target,
    props: { detail: unavailableDetail, busy: false, pending: true, onretry },
  });

  await expect.element(page.getByText('The re-launch was not confirmed. Retry the same request before starting another.')).toBeVisible();
  await page.getByRole('button', { name: 'Re-launch conflict resolution' }).click();
  expect(onretry).toHaveBeenCalledTimes(1);

  await unmount(instance);
  onretry.mockClear();

  instance = mount(ConflictRecovery, {
    target,
    props: { detail: unavailableDetail, busy: true, pending: true, onretry },
  });
  const form = target.querySelector('form');
  expect(form).not.toBeNull();
  form!.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
  expect(onretry).not.toHaveBeenCalled();
});

it('renders historical attempts without recovery controls when neither available nor pending', async () => {
  const detail = makeDetail({
    attention: null,
    actions: { approve: off, requestChanges: off, reject: off, retryPlanning: off, recheck: off, stop: ok, retryConflicts: off },
    conflictAttempts: [
      makeAttempt({
        attempt: 1, trigger: 'automatic', state: 'running', outcome: null,
        mergerModel: 'gpt-5', observedModel: 'gpt-5-mini', guidance: null, problemCode: null, problemNote: null,
      }),
      makeAttempt({
        attempt: 2, trigger: 'owner', state: 'completed', outcome: 'failed',
        mergerModel: 'gpt-5', observedModel: null, guidance: 'Keep lockfile',
        problemCode: 'CONFLICT_TIMED_OUT', problemNote: null,
      }),
      makeAttempt({
        attempt: 3, trigger: 'owner', state: 'completed', outcome: 'failed',
        mergerModel: 'gpt-5', observedModel: null, guidance: null,
        problemCode: 'CONFLICT_CHECKS_FAILED', problemNote: 'Checks failed after merge.',
      }),
    ],
  }, { state: 'working' });

  instance = mount(ConflictRecovery, {
    target,
    props: { detail, busy: false, pending: false, onretry: vi.fn() },
  });

  expect(target.textContent).not.toContain('Conflict resolution needs attention');
  await expect.element(page.getByText('Attempt 1 · Automatic · running')).toBeVisible();
  await expect.element(page.getByText('Merger model: gpt-5 · Observed model: gpt-5-mini')).toBeVisible();
  await expect.element(page.getByText('Attempt 2 · Owner re-launch · failed')).toBeVisible();
  await expect.element(page.getByText('Instructions: Keep lockfile')).toBeVisible();
  await expect.element(page.getByText('CONFLICT_TIMED_OUT')).toBeVisible();
  await expect.element(page.getByText('Checks failed after merge.')).toBeVisible();
});

it.each([
  ['the run is resolving conflicts', {}, { state: 'resolving_conflicts' }],
  ['the run stopped', {}, { state: 'stopped' }],
  ['the run waits for something else', { attention: { code: 'PLAN_INVALID', note: null } }, {}],
  ['there is no pull request', { pull: null }, {}],
  ['the server refuses a re-launch', { actions: { ...makeDetail().actions, retryConflicts: off } }, {}],
] as const)('does not offer a re-launch when %s', (_, patch: Partial<Detail>, run: Partial<Detail['run']>) => {
  instance = mount(ConflictRecovery, { target, props: { detail: makeDetail(patch, run), busy: false, pending: false, onretry: vi.fn() } });
  expect(target.querySelector('.conflict-recovery')).toBeNull();
});

it('renders nothing when conflict recovery is unavailable, not pending, and has no attempts', () => {
  const detail = makeDetail({
    attention: null,
    actions: { approve: off, requestChanges: off, reject: off, retryPlanning: off, recheck: off, stop: ok, retryConflicts: off },
    conflictAttempts: [],
  }, { state: 'working' });

  instance = mount(ConflictRecovery, {
    target,
    props: { detail, busy: false, pending: false, onretry: vi.fn() },
  });

  expect(target.querySelector('.conflict-recovery')).toBeNull();
});
