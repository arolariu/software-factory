import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { RunDetailDto } from '../../../../shared/slices/runs/schemas.js';
import { accessProblem } from '../../../shell/http/client.js';
import type { Family } from '../../../shell/ui/status-families.js';
import RunView from './RunView.svelte';
import '../../../portal.css';

type Detail = RunDetailDto;
type Availability = Detail['actions']['stop'];
type Piece = Detail['pieces'][number];
type Session = Detail['sessions'][number];
type Post = { url: string; body: unknown };
type Reply = (url: string, body: unknown) => Response | Promise<Response>;

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  target.remove();
});

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const at = '2026-11-28T10:00:00.000Z';
const available = { available: true } as const;
const unavailable = (reasonCode: string) => ({ available: false, reasonCode }) as const;
const accepted: Reply = () => Response.json({ operationId: 'op-1' }, { status: 202 });
const settled: Detail['actions'] = {
  approve: unavailable('NOT_AWAITING_APPROVAL'), requestChanges: unavailable('NOT_AWAITING_APPROVAL'),
  reject: unavailable('NOT_AWAITING_APPROVAL'), retryPlanning: unavailable('NOT_NEEDED'),
  recheck: unavailable('NOTHING_TO_RECHECK'), stop: available,
};

function runDetail(patch: Partial<Detail> = {}, run: Partial<Detail['run']> = {}): Detail {
  return {
    run: {
      runId: 'run-1', workItemKey: '42', title: 'Fix pagination on large imports', issueUrl: 'https://github.com/org/repo/issues/42',
      state: 'working', workMode: 'factory_managed', pieceCounts: {}, liveSessions: 0, usage: { measured: 41.2, unmeasuredSessions: 0 },
      updatedAt: at, ...run,
    },
    pull: null,
    planner: { model: 'gpt-5', reasoningEffort: null },
    implementer: { model: 'gpt-5', reasoningEffort: null },
    reviewer: { model: 'claude-sonnet-4.5', reasoningEffort: null, sameFamily: false },
    attention: null, plan: null, previousPlan: null, revisionsLeft: 3, pieces: [], sessions: [], actions: settled,
    activity: [], observedAt: null, ...patch,
  };
}

function planRevision(revision: number, decision: string | null = null): NonNullable<Detail['plan']> {
  return {
    revision, summary: `Revision ${revision} keeps imports resumable.`,
    pieces: [
      { id: 'p1', title: 'Page cursor encoding', scope: 'import cursor; tests over 10k rows', acceptanceChecks: ['Resumes'], dependsOn: [] },
      { id: 'p2', title: 'Import batching', scope: 'batched writes of 500', acceptanceChecks: ['Batches'], dependsOn: [] },
      { id: 'p3', title: 'Docs for large imports', scope: 'import guide', acceptanceChecks: ['Documented'], dependsOn: ['p1', 'p2'] },
    ],
    decision, feedback: decision ? 'Split the docs.' : null, documents: null, outsideFiles: null,
  };
}

function awaiting(revision: number, requestChanges: Availability = available): Detail {
  return runDetail({
    plan: planRevision(revision), previousPlan: revision > 1 ? planRevision(revision - 1, 'request_changes') : null,
    revisionsLeft: 3 - revision, actions: { ...settled, approve: available, requestChanges, reject: available },
  }, { state: 'awaiting_approval' });
}

function piece(id: string, title: string, patch: Partial<Piece> = {}): Piece {
  return {
    id, ordinal: 1, title, state: 'filed', blocker: null, dependsOn: [], label: null, issue: null, pr: null, checks: null,
    checkCounts: null, round: 0, openFindings: null, review: null, blockerNote: null, note: null, previousPrs: [],
    reviewAttempt: patch.round ?? 0, automaticFixesUsed: 0, ownerCycles: 0, acceptedRisk: false, decisionId: null, failedChecks: null,
    actions: { retryPiece: unavailable('NOT_NEEDED'), retryReview: unavailable('NOT_NEEDED') }, ...patch,
  };
}

const issue = (number: number) => ({ number, url: `https://github.com/org/repo/issues/${number}` });
const pr = (number: number) => ({ number, url: `https://github.com/org/repo/pull/${number}`, headSha: `sha-${number}` });
const task = (name: string) => `https://github.com/org/repo/tasks/${name}`;

function session(role: string, state: string | null, patch: Partial<Session> = {}): Session {
  return { id: `${role}-${state}`, role, pieceId: null, model: 'gpt-5', state, observedAt: null, url: null, usage: null, ...patch };
}

function show(reads: (Detail | Response | Promise<Response>)[], reply: Reply = accepted, accessLost = false) {
  const posts: Post[] = [];
  let count = 0;
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/runs/run-1') {
      const next = reads[Math.min(count++, reads.length - 1)];
      return next instanceof Response || next instanceof Promise ? next : Response.json(next);
    }
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.startsWith('/api/runs/run-1/') && init?.method === 'POST') {
      const body: unknown = JSON.parse(String(init.body));
      posts.push({ url, body });
      return reply(url, body);
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal('fetch', fetcher);
  const onAccessLost = vi.fn((_error: unknown) => accessLost);
  app = mount(RunView, { target, props: { runId: 'run-1', lifetime: new AbortController().signal, onAccessLost } });
  return { posts, onAccessLost, reads: () => count };
}

const button = (name: string) => page.getByRole('button', { name, exact: true });
const lines = (items: Element[]) => items.map((item) => item.textContent?.replace(/\s+/g, ' ').trim());

it('re-launches conflicts with optional guidance and displays repeated attempts outside activity', async () => {
  const attempt = {
    attempt: 1, trigger: 'automatic' as const, guidance: null, mergerModel: 'merger', observedModel: null,
    expectedBaseSha: 'base', expectedHeadSha: 'head', state: 'completed' as const, outcome: 'failed' as const,
    problemCode: 'CONFLICT_CHECKS_FAILED', problemNote: 'Checks failed.', createdAt: at, updatedAt: at,
  };
  const failed = runDetail({
    pull: pr(84), attention: { code: 'CONFLICT_CHECKS_FAILED', note: 'Checks failed.' },
    actions: { ...settled, retryConflicts: available }, conflictAttempts: [
      attempt, { ...attempt, attempt: 2, trigger: 'owner', guidance: 'Keep both changes.', observedModel: 'observed' },
    ],
    activity: [{ at, kind: 'note', label: 'Conflict retry requested with owner guidance', pieceId: null }],
  }, { state: 'needs_attention', workMode: 'github_managed' });
  const { posts } = show([failed]);
  await expect.element(button('Re-launch with instructions')).toBeVisible();
  await expect.element(page.getByText('Instructions: Keep both changes.')).toBeVisible();
  expect(target.querySelector('.activity')?.textContent).not.toContain('Keep both changes.');
  await button('Re-launch with instructions').click();
  await page.getByLabelText(/Additional context for Copilot/).fill('discard this');
  await button('Cancel').click();
  await button('Re-launch with instructions').click();
  await expect.element(page.getByLabelText(/Additional context for Copilot/)).toHaveValue('');
  await page.getByLabelText(/Additional context for Copilot/).fill('  Preserve both changes.  ');
  await button('Re-launch conflict resolution').click();
  await vi.waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]).toEqual({
    url: '/api/runs/run-1/actions',
    body: { requestId: expect.stringMatching(uuid), action: 'retry_conflicts', guidance: 'Preserve both changes.' },
  });
  await expect.element(button('Re-launch with instructions')).toBeVisible();
  await button('Re-launch with instructions').click();
  await button('Re-launch conflict resolution').click();
  await vi.waitFor(() => expect(posts).toHaveLength(2));
  expect(posts[1]?.body).toEqual({ requestId: expect.stringMatching(uuid), action: 'retry_conflicts' });
  await expect.element(button('Re-launch with instructions')).toBeEnabled();
});

it('holds a re-launch after acceptance until a fresh run read succeeds', async () => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const failed = runDetail({
    pull: pr(84), attention: { code: 'CONFLICT_CHECKS_FAILED', note: 'Checks failed.' },
    actions: { ...settled, retryConflicts: available, recheck: available },
  }, { state: 'needs_attention', workMode: 'github_managed' });
  let release: (response: Response) => void = () => {};
  const delayed = new Promise<Response>((resolve) => { release = resolve; });
  const { posts, reads, onAccessLost } = show([failed, delayed, failed]);
  await expect.element(button('Re-launch with instructions')).toBeVisible();
  expect(target.textContent).not.toContain('Recheck');
  await button('Re-launch with instructions').click();
  await button('Re-launch conflict resolution').click();
  await vi.waitFor(() => expect(posts).toHaveLength(1));
  await vi.waitFor(() => expect(reads()).toBe(2));
  await expect.element(button('Re-launch with instructions')).toBeDisabled();
  release(new Response(null, { status: 500 }));
  await vi.waitFor(() => expect(onAccessLost).toHaveBeenCalled());
  await expect.element(page.getByText("This run couldn't be loaded.")).toBeVisible();
  await expect.element(button('Re-launch with instructions')).toBeDisabled();
  await button('Retry').click();
  await expect.element(button('Re-launch with instructions')).toBeEnabled();
  expect(posts).toHaveLength(1);
});

it('retains the original conflict request after a lost response and failed refresh', async () => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const failed = runDetail({
    pull: pr(84), attention: { code: 'CONFLICT_CHECKS_FAILED', note: 'Checks failed.' },
    actions: { ...settled, retryConflicts: available },
  }, { state: 'needs_attention', workMode: 'github_managed' });
  let calls = 0;
  const { posts } = show([failed, new Response(null, { status: 500 }), failed], () => {
    if (++calls === 1) return Promise.reject(new TypeError('Lost response'));
    if (calls === 2) return Response.json({ code: 'ACTION_UNAVAILABLE' }, { status: 400 });
    return Response.json({ operationId: 'op-1' }, { status: 202 });
  });
  await button('Re-launch with instructions').click();
  await page.getByLabelText('Additional context for Copilot (optional)').fill('Keep both changes.');
  await button('Re-launch conflict resolution').click();
  await expect.element(page.getByText('The re-launch was not confirmed. Retry the same request before starting another.')).toBeVisible();
  await expect.element(page.getByLabelText('Additional context for Copilot (optional)')).toBeDisabled();
  await expect.element(button('Cancel')).toBeDisabled();
  await button('Re-launch conflict resolution').click();
  await vi.waitFor(() => expect(posts).toHaveLength(2));
  expect(posts[1]).toEqual(posts[0]);
  await expect.element(button('Cancel')).toBeDisabled();
  await button('Re-launch conflict resolution').click();
  await vi.waitFor(() => expect(posts).toHaveLength(3));
  expect(posts[2]).toEqual(posts[0]);
  await expect.element(button('Re-launch with instructions')).toBeEnabled();
});

it('offers recheck for an invalid pull head', async () => {
  const invalid = runDetail({
    pull: pr(84), attention: { code: 'PULL_HEAD_INVALID', note: 'Invalid head.' },
    actions: { ...settled, recheck: available, retryConflicts: unavailable('NOT_NEEDED') },
  }, { state: 'needs_attention', workMode: 'github_managed' });
  const { posts } = show([invalid]);
  await button('Recheck').click();
  await vi.waitFor(() => expect(posts[0]?.body).toEqual({ requestId: expect.stringMatching(uuid), action: 'recheck' }));
  expect(target.textContent).not.toContain('Re-launch with instructions');
});

it('shows Visual evidence needed and offers Retry with Copilot alongside Recheck', async () => {
  const held = runDetail({
    pull: pr(84),
    attention: { code: 'VISUAL_EVIDENCE_INVALID', note: 'Frontend work must include a "## Before and after" section.' },
    actions: { ...settled, recheck: available, retryVisualEvidence: available },
  }, { state: 'needs_attention', workMode: 'github_managed' });
  const { posts } = show([held]);
  await expect.element(page.getByRole('status')).toHaveTextContent(
    'Visual evidence needed. Frontend work must include a "## Before and after" section.',
  );
  expect(target.textContent).not.toContain('reason not recognized');
  await expect.element(button('Recheck')).toBeVisible();
  await button('Retry with Copilot').click();
  await vi.waitFor(() => expect(posts[0]?.body).toEqual({
    requestId: expect.stringMatching(uuid), action: 'retry_visual_evidence',
  }));
});

it('allows editing again after a confirmed conflict retry rejection', async () => {
  const failed = runDetail({
    pull: pr(84), attention: { code: 'CONFLICT_CHECKS_FAILED', note: 'Checks failed.' },
    actions: { ...settled, retryConflicts: available },
  }, { state: 'needs_attention', workMode: 'github_managed' });
  show([failed], () => Response.json({ code: 'ACTION_UNAVAILABLE' }, { status: 400 }));
  await button('Re-launch with instructions').click();
  await button('Re-launch conflict resolution').click();
  await expect.element(button('Cancel')).toBeEnabled();
  await button('Cancel').click();
  await expect.element(button('Re-launch with instructions')).toBeEnabled();
});

it.each([
  ['resolving_conflicts', true, true], ['stopping', true, true], ['stopped', true, true],
  ['needs_attention', false, true], ['needs_attention', true, false],
] as const)('does not offer conflict re-launch in %s with unavailable prerequisites', async (state, hasPull, allowed) => {
  show([runDetail({
    pull: hasPull ? pr(84) : null, attention: { code: 'CONFLICT_RESOLUTION_FAILED', note: null },
    actions: { ...settled, retryConflicts: allowed ? available : unavailable('SESSION_ACTIVE') },
  }, { state, workMode: 'github_managed' })]);
  await expect.element(page.getByRole('heading', { level: 2 })).toBeVisible();
  expect(target.textContent).not.toContain('Re-launch with instructions');
});

// The summary reads the run's work mode, and its state in a chip of its family.
async function expectState(mode: string, label: string, family: Family) {
  await expect.element(page.getByText(mode)).toBeVisible();
  const chip = page.getByText(label);
  await expect.element(chip).toHaveClass('status');
  await expect.element(chip).toHaveAttribute('data-family', family);
}

function visible() {
  let state: DocumentVisibilityState = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => state);
  return (next: DocumentVisibilityState) => { state = next; };
}

it('approves the shown revision', async () => {
  const { posts } = show([awaiting(2)]);
  await expect.element(page.getByRole('heading', { level: 2, name: '#42 Fix pagination on large imports' })).toBeVisible();
  await expectState('Factory-managed', 'Awaiting your approval', 'decision');
  await expect.element(page.getByText('41.2 credits')).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Plan v2 (v1: changes requested)' })).toBeVisible();
  await expect.element(page.getByText('Revision 2 keeps imports resumable.')).toBeVisible();
  expect(lines(page.getByRole('list', { name: 'Plan v2 (v1: changes requested)' }).getByRole('listitem').elements())).toEqual([
    'Page cursor encoding scope: import cursor; tests over 10k rows',
    'Import batching scope: batched writes of 500',
    'Docs for large imports scope: import guide depends on 1, 2',
  ]);
  expect(target.textContent).not.toContain('Status from GitHub');
  await button('Approve plan').click();
  await expect.element(page.getByRole('status').filter({ hasText: 'Plan approved.' })).toBeVisible();
  expect(target.textContent).not.toContain('Request accepted.');
  expect(posts).toEqual([
    { url: '/api/runs/run-1/plan-decisions', body: { requestId: expect.stringMatching(uuid), revision: 2, decision: 'approve' } },
  ]);
});

it('requests changes with feedback', async () => {
  const { posts } = show([awaiting(1)]);
  const request = button('Request changes…');
  await request.click();
  const field = page.getByLabelText('Feedback for the planner');
  await expect.element(field).toHaveFocus();
  await expect.element(field).toHaveAttribute('maxlength', '4000');
  await expect.element(field).toHaveAccessibleDescription('Up to 4,000 characters.');
  await field.fill('   ');
  await expect.element(button('Send')).toBeDisabled();
  await button('Cancel').click();
  await expect.element(request).toHaveFocus();
  await request.click();
  await expect.element(field).toHaveValue('');
  await field.fill('  Split the docs into their own piece.  ');
  await button('Send').click();
  await expect.element(page.getByText('Changes requested.')).toBeVisible();
  await expect.element(field).not.toBeInTheDocument();
  expect(posts).toEqual([{ url: '/api/runs/run-1/plan-decisions', body: {
    requestId: expect.stringMatching(uuid), revision: 1, decision: 'request_changes', feedback: 'Split the docs into their own piece.',
  } }]);
});

it('refreshes after PLAN_REVISION_CHANGED', async () => {
  const replies = [Response.json({ code: 'PLAN_REVISION_CHANGED' }, { status: 409 }), Response.json({ operationId: 'op-2' }, { status: 202 })];
  const { posts, reads } = show([awaiting(1), awaiting(2)], () => replies.shift()!);
  await expect.element(page.getByRole('heading', { name: 'Plan v1', exact: true })).toBeVisible();
  await button('Approve plan').click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('The plan changed. Review the new revision.');
  expect(reads()).toBe(2);
  await expect.element(page.getByRole('heading', { name: 'Plan v2 (v1: changes requested)' })).toBeVisible();
  await button('Approve plan').click();
  await expect.element(page.getByText('Plan approved.')).toBeVisible();
  expect(posts.map(({ body }) => body)).toEqual([
    { requestId: expect.stringMatching(uuid), revision: 1, decision: 'approve' },
    { requestId: expect.stringMatching(uuid), revision: 2, decision: 'approve' },
  ]);
  expect(new Set(posts.map(({ body }) => (body as { requestId: string }).requestId)).size).toBe(2);
});

it('explains why Request changes is unavailable after revision 3', async () => {
  show([awaiting(3, unavailable('REVISION_LIMIT'))]);
  const request = button('Request changes…');
  await expect.element(request).toHaveAttribute('aria-disabled', 'true');
  (request.element() as HTMLButtonElement).focus();
  await expect.element(request).toHaveFocus();
  (request.element() as HTMLButtonElement).click();
  expect(document.querySelector('textarea')).toBeNull();
  await expect.element(request).toHaveAccessibleDescription('A plan can have at most 3 revisions. Approve or reject this one.');
  await expect.element(button('Approve plan')).toBeEnabled();
  await expect.element(button('Reject')).toBeEnabled();
});

it('rejects the shown revision after confirmation', async () => {
  const { posts } = show([awaiting(2)]);
  const reject = button('Reject');
  await reject.click();
  const question = page.getByRole('group', { name: 'Reject this plan? The run ends and no pieces are filed.' });
  await expect.element(question.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  await question.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(reject).toHaveFocus();
  expect(posts).toEqual([]);
  await reject.click();
  await question.getByRole('button', { name: 'Reject plan' }).click();
  await expect.element(page.getByText('Plan rejected.')).toBeVisible();
  await expect.element(question).not.toBeInTheDocument();
  expect(posts).toEqual([
    { url: '/api/runs/run-1/plan-decisions', body: { requestId: expect.stringMatching(uuid), revision: 2, decision: 'reject' } },
  ]);
});

it('retries a piece and a review', async () => {
  const { posts } = show([runDetail({ pieces: [
    piece('p1', 'Page cursor encoding', { state: 'failed', issue: issue(57), actions: { retryPiece: available, retryReview: unavailable('NOT_NEEDED') } }),
    piece('p2', 'Import batching', {
      ordinal: 2, state: 'in_review', blocker: 'reviewer_failed', issue: issue(58), pr: pr(62), checks: 'awaiting_approval', round: 1,
      actions: { retryPiece: unavailable('SESSION_ACTIVE'), retryReview: available },
    }),
    piece('p3', 'Docs for large imports', {
      ordinal: 3, state: 'ready', label: 'No checks', issue: issue(59), pr: pr(63), checks: 'none', round: 2, openFindings: 2,
    }),
    piece('p4', 'Cache warmup', { ordinal: 4, state: 'implementing', label: 'Assigned; waiting for GitHub', issue: issue(60), checks: 'passed' }),
    piece('p5', 'Release notes', { ordinal: 5, state: 'pending', checks: 'pending', openFindings: 1 }),
  ] })]);
  const pieces = page.getByRole('list', { name: 'Pieces' });
  await expect.element(pieces).toBeVisible();
  await expect.element(page.getByRole('heading', { level: 3, name: 'Pieces' })).toBeVisible();
  expect(lines(pieces.getByRole('listitem').elements())).toEqual([
    '#57 Page cursor encoding Failed Retry piece',
    '#58 Import batching In review PR #62 Review 1 · 0 of 2 automatic fixes used · 0 owner requests Checks awaiting approval Retry review',
    '#59 Docs for large imports No checks PR #63 Review 2 · 0 of 2 automatic fixes used · 0 owner requests 2 open findings',
    '#60 Cache warmup Assigned; waiting for GitHub Checks passed',
    'Release notes Not started Checks pending 1 open finding',
  ]);
  await expect.element(page.getByRole('link', { name: '#57' })).toHaveAttribute('href', 'https://github.com/org/repo/issues/57');
  await expect.element(page.getByRole('link', { name: 'PR #62' })).toHaveAttribute('href', 'https://github.com/org/repo/pull/62');
  await expect.element(button('Retry piece')).toHaveAccessibleDescription('#57 Page cursor encoding');
  await expect.element(button('Retry review')).toHaveAccessibleDescription('#58 Import batching');
  await button('Retry piece').click();
  await expect.element(page.getByText('Retrying piece #57 Page cursor encoding.')).toBeVisible();
  await button('Retry review').click();
  await expect.element(page.getByText('Retrying review of #58 Import batching.')).toBeVisible();
  await vi.waitFor(() => expect(posts).toHaveLength(2));
  expect(posts).toEqual([
    { url: '/api/runs/run-1/actions', body: { requestId: expect.stringMatching(uuid), action: 'retry_piece', pieceId: 'p1' } },
    { url: '/api/runs/run-1/actions', body: { requestId: expect.stringMatching(uuid), action: 'retry_review', pieceId: 'p2' } },
  ]);
  expect(target.textContent).not.toContain('Plan v');
});

it('shows check counts, the latest verdict, what stays unresolved and why a piece is blocked', async () => {
  const finding = (path: string, summary: string, line?: number) =>
    ({ severity: 'medium' as const, path, ...(line !== undefined && { line }), summary });
  show([runDetail({ pieces: [
    piece('p1', 'Page cursor encoding', {
      state: 'ready', issue: issue(57), pr: pr(61), checks: 'passed', checkCounts: { passed: 4, total: 4 }, round: 1, openFindings: 0,
      review: { verdict: 'approve', findings: [] },
    }),
    piece('p2', 'Import batching', {
      ordinal: 2, state: 'ready', issue: issue(58), pr: pr(62), checks: 'failed', checkCounts: { passed: 3, total: 4 }, round: 2,
      openFindings: 3, review: { verdict: 'changes_requested', findings: [
        finding('src/batch.ts', 'Writes batches of 501 <b>rows</b>.', 12), finding('docs/import.md', 'The guide names no batch size.'),
      ] },
    }),
    piece('p3', 'Docs for large imports', {
      ordinal: 3, state: 'failed', blocker: 'implementer_failed', label: 'The implementer failed', issue: issue(59),
      blockerNote: 'The session timed out.', actions: { retryPiece: available, retryReview: unavailable('NOT_NEEDED') },
    }),
    piece('p4', 'Cache warmup', {
      ordinal: 4, state: 'in_review', issue: issue(60), pr: pr(64), checks: 'awaiting_approval', checkCounts: { passed: 0, total: 0 },
      review: { verdict: 'changes_requested', findings: [finding('src/cache.ts', 'The cache never expires.')] },
    }),
  ] })]);
  const pieces = page.getByRole('list', { name: 'Pieces' });
  await expect.element(pieces).toBeVisible();
  const rows = pieces.getByRole('listitem').elements().filter((item) => item.parentElement?.getAttribute('aria-labelledby'));
  expect(lines(rows)).toEqual([
    '#57 Page cursor encoding Ready PR #61 Review 1 · 0 of 2 automatic fixes used · 0 owner requests Review approved Checks 4/4 passed',
    expect.stringMatching(/^#58 Import batching Ready PR #62 Review 2 · 0 of 2 automatic fixes used · 0 owner requests Changes requested Checks 3\/4 passed 3 open findings medium/),
    '#59 Docs for large imports The implementer failed The session timed out. Retry piece',
    '#60 Cache warmup In review PR #64 Changes requested Checks awaiting approval',
  ]);
  const unresolved = page.getByRole('list', { name: 'Unresolved in Import batching' });
  expect(lines(unresolved.getByRole('listitem').elements())).toEqual([
    'medium · src/batch.ts:12 · Writes batches of 501 <b>rows</b>.', 'medium · docs/import.md · The guide names no batch size.',
  ]);
  expect(target.querySelector('b')).toBeNull();
  expect(target.textContent).not.toContain('The cache never expires.');
});

it('takes the embedded run to the same decision and distinguishes accepted risk from approval', async () => {
  const { posts } = show([runDetail({
    attention: { code: 'PIECE_DECISION_REQUIRED', note: null },
    pendingItems: [{
      id: 'decision-choice:2', decisionId: 'choice:2', kind: 'decision', type: 'piece_decision',
      label: '2 findings', detail: 'Piece 2', pieceId: 'p2', pieceOrdinal: 2, since: at,
      actionLabel: 'Review evidence', externalUrl: null,
    }],
    pieces: [
      piece('p1', 'Cursor', { state: 'ready', acceptedRisk: true, failedChecks: 1,
        review: { verdict: 'approve', findings: [] }, checks: 'failed' }),
      piece('p2', 'Writes', { ordinal: 2, state: 'in_review', decisionId: 'choice:2',
        round: 5, automaticFixesUsed: 2, ownerCycles: 3, openFindings: 2,
        actions: { retryPiece: available, retryReview: available } }),
    ],
  }, { state: 'needs_attention' })]);
  await expect.element(page.getByRole('link', { name: 'Review evidence' }))
    .toHaveAttribute('href', '/runs/run-1#pending-decision-choice%3A2');
  await expect.element(page.getByText('Risk accepted')).toBeVisible();
  await expect.element(page.getByText(/Review 5.*2 of 2 automatic fixes used.*3 owner requests/)).toBeVisible();
  expect(target.textContent).not.toMatch(/Review approved|round 5 of 2/);
  expect(button('Retry piece').query()).toBeNull();
  expect(button('Retry review').query()).toBeNull();
  expect(posts).toEqual([]);
});

it('sends a held plan to its scope evidence without offering approval from the embedded view', async () => {
  const { posts } = show([runDetail({
    ...awaiting(1), run: { ...awaiting(1).run, state: 'needs_attention' },
    attention: { code: 'PHASE_SCOPE_INVALID', note: null },
    phaseHold: { holdId: 'plan-a', pass: 'planner_initial', pieceId: null, reasonCode: 'PHASE_SCOPE_INVALID', paths: ['code.ts'] },
    pendingItems: [{
      id: 'phase-a', holdId: 'plan-a', kind: 'action', type: 'phase_hold', label: 'Phase scope needs attention',
      detail: 'Check the branch.', pieceId: null, pieceOrdinal: null, since: at, actionLabel: 'Recheck scope', externalUrl: null,
    }],
  })]);
  await expect.element(page.getByRole('link', { name: 'Inspect phase changes' })).toHaveAttribute('href', '/runs/run-1#pending-phase-a');
  expect(button('Approve plan').query()).toBeNull();
  expect(posts).toEqual([]);
});

it('names the closed pull requests a piece replaces', async () => {
  const closed = (number: number) => ({ number, url: `https://github.com/org/repo/pull/${number}` });
  show([runDetail({ pieces: [
    piece('p1', 'Page cursor encoding', { state: 'implementing', issue: issue(57), previousPrs: [closed(61)] }),
    piece('p2', 'Import batching', { ordinal: 2, state: 'in_review', issue: issue(58), pr: pr(64), previousPrs: [closed(59), closed(62)] }),
  ] })]);
  const pieces = page.getByRole('list', { name: 'Pieces' });
  await expect.element(pieces).toBeVisible();
  expect(lines(pieces.getByRole('listitem').elements())).toEqual([
    '#57 Page cursor encoding Implementing Replaces PR #61 (closed)',
    '#58 Import batching In review PR #64 Replaces PR #59, PR #62 (closed)',
  ]);
  for (const number of [59, 61, 62]) {
    await expect.element(page.getByRole('link', { name: `PR #${number}` })).toHaveAttribute('href', closed(number).url);
  }
});

it('confirms before stopping', async () => {
  const { posts } = show([runDetail({}, { workMode: 'github_managed' })]);
  const stop = button('Stop run');
  await stop.click();
  const question = page.getByRole('group', { name: 'Stop this run? Sessions already running on GitHub finish on their own.' });
  await expect.element(question.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  await question.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(stop).toHaveFocus();
  expect(posts).toEqual([]);
  await stop.click();
  await question.getByRole('button', { name: 'Stop run' }).click();
  await expect.element(page.getByText('Stopping the run.')).toBeVisible();
  expect(posts).toEqual([{ url: '/api/runs/run-1/stop', body: { confirmed: true } }]);
});

it('lists the live sessions of a stopping run and omits ended ones', async () => {
  show([runDetail({
    pieces: [
      piece('p1', 'Page cursor encoding', { state: 'implementing', issue: issue(57) }),
      piece('p2', 'Import batching', { ordinal: 2, state: 'in_review', issue: issue(58), pr: pr(62) }),
      piece('p3', 'Release notes', { ordinal: 3, state: 'pending' }),
    ],
    sessions: [
      session('planner', 'completed', { url: task('planner') }),
      session('implementer', 'in_progress', { pieceId: 'p1', url: task('p1') }),
      session('implementer', 'failed', { pieceId: 'p2', url: task('p2-first') }),
      session('reviewer', 'queued', { pieceId: 'p2', url: task('review') }),
      session('reviewer', 'cancelled', { pieceId: 'p1', url: task('cancelled') }),
      session('implementer', 'queued', { pieceId: 'p3', url: task('p3') }),
      session('implementer', null, { pieceId: 'p2', url: task('unobserved') }),
    ],
    actions: { ...settled, stop: unavailable('ALREADY_STOPPING') },
  }, { state: 'stopping', workMode: 'github_managed' })]);
  const live = page.getByRole('list', { name: 'Live sessions on GitHub' });
  await expect.element(live).toBeVisible();
  expect(lines(live.getByRole('listitem').elements())).toEqual([
    'Implementer for #57 Page cursor encoding In progress',
    'Reviewer for #58 Import batching Queued',
    'Implementer for Release notes Queued',
  ]);
  expect(live.getByRole('link').elements().map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
    ['Implementer for #57 Page cursor encoding', task('p1')],
    ['Reviewer for #58 Import batching', task('review')],
    ['Implementer for Release notes', task('p3')],
  ]);
  expect(target.textContent).not.toContain('Stop run');
});

it('links an agent_waiting piece to its latest implementer session', async () => {
  show([runDetail({
    pieces: [
      piece('p1', 'Page cursor encoding', { state: 'implementing', blocker: 'agent_waiting', issue: issue(57) }),
      piece('p2', 'Import batching', { ordinal: 2, state: 'revising', blocker: 'agent_waiting', issue: issue(58), pr: pr(62), round: 1 }),
      piece('p3', 'Docs for large imports', { ordinal: 3, state: 'implementing', issue: issue(59) }),
    ],
    sessions: [
      session('implementer', 'waiting_for_user', { id: 'p1-new', pieceId: 'p1', observedAt: '2026-11-28T10:05:00.000Z', url: task('p1-new') }),
      session('implementer', 'failed', { id: 'p1-old', pieceId: 'p1', observedAt: '2026-11-28T10:01:00.000Z', url: task('p1-old') }),
      session('reviewer', 'waiting_for_user', { pieceId: 'p1', observedAt: '2026-11-28T10:09:00.000Z', url: task('p1-review') }),
      session('implementer', 'completed', { id: 'p2-first', pieceId: 'p2', url: task('p2-first') }),
      session('implementer', 'waiting_for_user', { id: 'p2-second', pieceId: 'p2', url: task('p2-second') }),
      session('implementer', 'in_progress', { id: 'p3', pieceId: 'p3', observedAt: '2026-11-28T10:10:00.000Z', url: task('p3') }),
    ],
  })]);
  const rows = page.getByRole('list', { name: 'Pieces' }).getByRole('listitem');
  const waiting = (row: number) => rows.nth(row).getByRole('link', { name: 'Copilot is waiting for you' });
  await expect.element(waiting(0)).toHaveAttribute('href', task('p1-new'));
  await expect.element(waiting(0)).toHaveAccessibleDescription('#57 Page cursor encoding');
  await expect.element(waiting(1)).toHaveAttribute('href', task('p2-second'));
  expect(rows.nth(2).element().textContent).not.toContain('Copilot is waiting for you');
  expect(target.textContent).not.toContain('Live sessions on GitHub');
});

it('links the planner session when the planner is waiting', async () => {
  show([runDetail({
    attention: { code: 'PLANNER_WAITING', note: null },
    sessions: [
      session('planner', 'waiting_for_user', { id: 'planner-new', observedAt: '2026-11-28T10:05:00.000Z', url: task('planner-new') }),
      session('planner', 'failed', { id: 'planner-old', observedAt: '2026-11-28T10:01:00.000Z', url: task('planner-old') }),
    ],
  }, { state: 'needs_attention' })]);
  await expect.element(page.getByRole('status').filter({ hasText: 'planner' })).toHaveTextContent('The planner is asking you something.');
  await expect.element(page.getByRole('link', { name: 'Open the planner session' })).toHaveAttribute('href', task('planner-new'));
});

it.each([
  ['a live session', 'Planner', 'Planner',
    runDetail({ sessions: [session('planner', 'in_progress')], actions: { ...settled, stop: unavailable('ALREADY_STOPPING') } }, { state: 'stopping' })],
  ['a waiting piece', 'Copilot is waiting for you', 'Copilot is waiting for you', runDetail({
    pieces: [piece('p1', 'Page cursor encoding', { state: 'implementing', blocker: 'agent_waiting', issue: issue(57) })],
    sessions: [session('implementer', 'waiting_for_user', { pieceId: 'p1' })],
  })],
  ['a waiting planner', 'The planner is asking you something.', 'Open the planner session', runDetail({
    attention: { code: 'PLANNER_WAITING', note: null }, sessions: [session('planner', 'waiting_for_user')],
  }, { state: 'needs_attention' })],
] as const)('renders no link for %s without a verified session URL', async (_case, text, link, detail) => {
  show([detail]);
  await expect.element(page.getByText(text, { exact: true })).toBeVisible();
  expect(page.getByRole('link', { name: link }).query()).toBeNull();
});

it('shows GitHub status age for GitHub-managed runs', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now: Date.parse(at) });
  visible();
  const github = { workMode: 'github_managed' };
  show([runDetail({ observedAt: null }, github), runDetail({ observedAt: '2026-11-28T09:59:53.000Z' }, github)]);
  await expectState('GitHub-managed', 'Working', 'working');
  await expect.element(page.getByText('No status from GitHub yet.')).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Open in GitHub' })).toHaveAttribute('href', 'https://github.com/org/repo/issues/42');
  vi.advanceTimersByTime(5_000);
  await expect.element(page.getByText('Status from GitHub, 12 s ago')).toBeVisible();
  vi.advanceTimersByTime(60_000);
  await expect.element(page.getByText('Status from GitHub, 1 min ago')).toBeVisible();
});

it("links a GitHub-managed run's pull request, plan documents, outside-file warning and piece notes", async () => {
  const documents = {
    headSha: 'abc123',
    plan: 'https://github.com/org/repo/blob/abc123/docs/plans/issue-42/plan.md',
    adr: 'https://github.com/org/repo/blob/abc123/docs/plans/issue-42/adr.md',
  };
  show([runDetail({
    pull: { number: 43, url: 'https://github.com/org/repo/pull/43' },
    plan: { ...planRevision(1), documents, outsideFiles: 2 },
    revisionsLeft: 2,
    actions: { ...settled, approve: available, requestChanges: available, reject: available },
  }, { state: 'awaiting_approval', workMode: 'github_managed' })]);
  await expect.element(page.getByRole('link', { name: 'PR #43' })).toHaveAttribute('href', 'https://github.com/org/repo/pull/43');
  await expect.element(page.getByText('Draft', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'plan.md' })).toHaveAttribute('href', documents.plan);
  await expect.element(page.getByRole('link', { name: 'adr.md' })).toHaveAttribute('href', documents.adr);
  await expect.element(page.getByText('This pull request also changes 2 files outside the plan documents.')).toBeVisible();
});

it('uses singular wording when a plan PR changes 1 file outside the plan documents', async () => {
  show([runDetail({
    pull: { number: 44, url: 'https://github.com/org/repo/pull/44' },
    plan: { ...planRevision(1), outsideFiles: 1 },
  }, { state: 'awaiting_plan_approval', workMode: 'github_managed' })]);
  await expect.element(page.getByText('This pull request also changes 1 file outside the plan documents.')).toBeVisible();
});

it('shows plan documents above pieces, piece notes, and links a waiting GitHub-managed reviewer session', async () => {
  const documents = {
    headSha: 'abc123',
    plan: 'https://github.com/org/repo/blob/abc123/docs/plans/issue-42/plan.md',
    adr: 'https://github.com/org/repo/blob/abc123/docs/plans/issue-42/adr.md',
  };
  show([runDetail({
    pull: { number: 43, url: 'https://github.com/org/repo/pull/43' },
    plan: { ...planRevision(1, 'approve'), documents, outsideFiles: 0 },
    pieces: [
      piece('p1', 'Page cursor encoding', {
        state: 'in_review', blocker: 'agent_waiting', note: 'The plan documents changed after approval.',
      }),
    ],
    sessions: [
      session('implementer', 'idle', { id: 'p1-impl', pieceId: 'p1', observedAt: '2026-11-28T10:01:00.000Z', url: task('p1-impl') }),
      session('reviewer', 'waiting_for_user', { id: 'p1-rev', pieceId: 'p1', observedAt: '2026-11-28T10:05:00.000Z', url: task('p1-rev') }),
    ],
  }, { state: 'working', workMode: 'github_managed' })]);
  await expect.element(page.getByRole('link', { name: 'plan.md' })).toHaveAttribute('href', documents.plan);
  await expect.element(page.getByRole('link', { name: 'adr.md' })).toHaveAttribute('href', documents.adr);
  await expect.element(page.getByText('The plan documents changed after approval.')).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Copilot is waiting for you' })).toHaveAttribute('href', task('p1-rev'));
});

it('stops polling when hidden or terminal', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const setVisibility = visible();
  const { reads } = show([runDetail(), runDetail({}, { state: 'waiting_for_merge' }), runDetail({}, { state: 'stopped' })]);
  await expectState('Factory-managed', 'Working', 'working');
  expect(reads()).toBe(1);
  vi.advanceTimersByTime(5_000);
  expect(reads()).toBe(2);
  await expectState('Factory-managed', 'Merge needed', 'decision');
  setVisibility('hidden');
  vi.advanceTimersByTime(15_000);
  expect(reads()).toBe(2);
  setVisibility('visible');
  vi.advanceTimersByTime(5_000);
  expect(reads()).toBe(3);
  await expectState('Factory-managed', 'Stopped', 'stopped');
  vi.advanceTimersByTime(15_000);
  expect(reads()).toBe(3);
});

it('keeps the newest state when an older read finishes late', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  visible();
  const late = Promise.withResolvers<Response>();
  const { reads } = show([runDetail(), late.promise, runDetail({}, { state: 'stopping' })]);
  await expectState('Factory-managed', 'Working', 'working');
  vi.advanceTimersByTime(5_000);
  expect(reads()).toBe(2);
  await button('Stop run').click();
  await page.getByRole('group').getByRole('button', { name: 'Stop run' }).click();
  await expectState('Factory-managed', 'Stopping', 'waiting');
  vi.advanceTimersByTime(5_000);
  expect(reads()).toBe(4);
  const response = Response.json(runDetail({}, { state: 'needs_attention' }));
  const parsed = Promise.withResolvers<void>();
  const json = response.json.bind(response);
  vi.spyOn(response, 'json').mockImplementation(async () => {
    const body: unknown = await json();
    parsed.resolve();
    return body;
  });
  late.resolve(response);
  await parsed.promise;
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  // Read once: a polling check advances the fake clock to the next read, which would hide a late read that applied.
  const chip = target.querySelector('.summary .status');
  expect([chip?.textContent, chip?.getAttribute('data-family')]).toEqual(['Stopping', 'waiting']);
  expect(reads()).toBe(4);
});

it('shows the effect named by needs_recovery', async () => {
  const { posts } = show([runDetail({
    attention: { code: 'EFFECT_UNCERTAIN', note: "Couldn't confirm: create issue for piece p2" },
    actions: { ...settled, recheck: available },
  }, { state: 'needs_recovery' })]);
  await expect.element(page.getByRole('status').filter({ hasText: 'GitHub' }))
    .toHaveTextContent("Software Factory couldn't confirm a change on GitHub. Couldn't confirm: create issue for piece p2");
  await expectState('Factory-managed', 'Needs recovery', 'action');
  await button('Recheck').click();
  await expect.element(page.getByText('Rechecking.')).toBeVisible();
  expect(posts).toEqual([{ url: '/api/runs/run-1/actions', body: { requestId: expect.stringMatching(uuid), action: 'recheck' } }]);
});

it('shows the loadout problem and restart guidance for a held BYOC run', async () => {
  const note = 'Stop this run, check the default loadout in Settings and start a new run.';
  show([runDetail({
    attention: { code: 'BYOC_LOADOUT_INVALID', note },
  }, { state: 'needs_attention', workMode: 'byoc' })]);

  await expect.element(page.getByRole('status')).toHaveTextContent(`Pinned loadout unavailable. ${note}`);
  await expectState('BYOC', 'Needs you', 'action');
  expect(target.textContent).not.toContain('BYOC_LOADOUT_INVALID');
});

it('retries planning that needs attention', async () => {
  const { posts } = show([runDetail({
    attention: { code: 'PLAN_INVALID', note: 'The plan named piece p9.' }, sessions: [session('planner', 'failed', { url: task('planner') })],
    actions: { ...settled, retryPlanning: available },
  }, { state: 'needs_attention' })]);
  await expect.element(page.getByText('Planning needs a retry. The plan named piece p9.')).toBeVisible();
  await expect.element(page.getByText('Sessions: planner failed · implementers 0 · reviewer 0')).toBeVisible();
  expect(page.getByRole('link', { name: 'Open the planner session' }).query()).toBeNull();
  await button('Retry planning').click();
  await expect.element(page.getByText('Retrying planning.')).toBeVisible();
  expect(posts).toEqual([{ url: '/api/runs/run-1/actions', body: { requestId: expect.stringMatching(uuid), action: 'retry_planning' } }]);
  expect(target.textContent).not.toContain('Recheck');
});

it.each([
  ['RUNS_DISABLED', 'Team runs are turned off.', '/settings/factory'], ['PLAN_INVALID', 'Planning needs a retry.', undefined],
] as const)('links Settings only when team runs are off (%s)', async (code, words, href) => {
  show([runDetail({ attention: { code, note: null } }, { state: 'needs_attention' })]);
  await expect.element(page.getByText(words, { exact: true })).toBeVisible();
  expect(page.getByRole('link', { name: 'Open Settings' }).query()?.getAttribute('href')).toBe(href);
});

it.each([
  ['REAUTH_REQUIRED', 'action'], ['PLANNER_WAITING', 'decision'], ['ISSUE_GONE', 'failed'], ['EFFECT_UNCERTAIN', 'action'],
  ['GENERATION_ADVANCED', 'waiting'], ['CONNECTION_REMOVED', 'stopped'],
] as const)('styles the %s reason as %s', async (code, family) => {
  show([runDetail({ attention: { code, note: null } }, { state: 'needs_attention' })]);
  await expect.element(page.getByRole('heading', { name: '#42 Fix pagination on large imports' })).toBeVisible();
  const box = target.querySelector<HTMLElement>('.attention')!;
  const look = getComputedStyle(box);
  // As on the chips, amber means only a decision the person owes, and an outline only an action.
  const amber = look.backgroundColor === 'rgb(255, 240, 215)';
  const outlined = look.borderTopColor !== 'rgba(0, 0, 0, 0)';
  expect([box.getAttribute('data-family'), amber, outlined]).toEqual([family, family === 'decision', family === 'action']);
});

it('explains an unknown hold without exposing the machine reason', async () => {
  show([runDetail({ attention: { code: 'NEW_REASON', note: null } }, { state: 'needs_attention' })]);
  await expect.element(page.getByRole('status').filter({ hasText: 'not recognized' }))
    .toMatchTextContent('Needs you · reason not recognized.');
  const box = target.querySelector<HTMLElement>('.attention')!;
  expect(box.textContent).not.toContain('NEW_REASON');
  expect(box.getAttribute('data-family')).toBe('unknown');
});

it('summarises sessions and the latest activity', async () => {
  const activity = Array.from({ length: 12 }, (_, index) => ({
    at: `2026-11-28T10:${String(index).padStart(2, '0')}:00.000Z`, kind: 'note', label: `Step ${index + 1}`, pieceId: null,
  }));
  show([runDetail({
    reviewer: { model: 'gpt-5-mini', reasoningEffort: null, sameFamily: true },
    sessions: [session('planner', 'completed'), session('implementer', 'in_progress'), session('implementer', 'completed'), session('reviewer', null)],
    activity: [...activity.slice(6), ...activity.slice(0, 6)],
  })]);
  await expect.element(page.getByText('Sessions: planner ✓ · implementers 2 · reviewer 1')).toBeVisible();
  await expect.element(page.getByText('The reviewer is from the same model family as the implementer.')).toBeVisible();
  const entries = page.getByRole('list', { name: 'Activity' }).getByRole('listitem').elements();
  expect(entries.map((entry) => [entry.querySelector('time')?.getAttribute('title'), entry.querySelector('span')?.textContent]))
    .toEqual(Array.from({ length: 10 }, (_, index) => [`2026-11-28 10:${String(11 - index).padStart(2, '0')}:00 UTC`, `Step ${12 - index}`]));
  const time = getComputedStyle(entries[0]!.querySelector('time')!);
  expect([time.fontFamily.split(',')[0], time.color]).toEqual(['Consolas', 'rgb(83, 91, 118)']);
});

it('lines up activity labels after times of different lengths', async () => {
  vi.setSystemTime(Date.parse('2026-11-28T12:00:00.000Z'));
  show([runDetail({ activity: [
    { at: '2026-11-28T11:59:15.000Z', kind: 'tool', label: 'Edited files', pieceId: null },
    { at: '2026-11-28T11:48:00.000Z', kind: 'tool', label: 'Ran a command', pieceId: null },
    { at: '2026-11-28T10:48:00.000Z', kind: 'state', label: 'Working', pieceId: null },
  ] })]);
  const list = page.getByRole('list', { name: 'Activity' });
  await expect.element(list).toBeVisible();
  const entries = list.getByRole('listitem').elements();
  expect(entries.map((entry) => entry.querySelector('time')?.textContent)).toEqual(['45 s', '12 m', '1 h 12 m']);
  const starts = entries.map((entry) => entry.querySelector('span')!.getBoundingClientRect().left);
  expect(starts).toEqual([starts[0], starts[0], starts[0]]);
});

it('explains a run that cannot be loaded and keeps retrying it', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  visible();
  const { reads } = show([new Response(null, { status: 502 }), new Response(null, { status: 502 }), runDetail()]);
  await expect.element(page.getByRole('alert')).toHaveTextContent("This run couldn't be loaded.");
  vi.advanceTimersByTime(5_000);
  expect(reads()).toBe(2);
  await button('Retry').click();
  await expectState('Factory-managed', 'Working', 'working');
  await expect.element(page.getByText('Sessions: planner pending · implementers 0 · reviewer 0')).toBeVisible();
  expect(reads()).toBe(3);
  expect(target.querySelector('[role="alert"]')).toBeNull();
});

it('shows a rejected plan without actions', async () => {
  const ended = unavailable('TERMINAL');
  show([runDetail({
    plan: planRevision(2, 'reject'), previousPlan: planRevision(1, 'request_changes'), revisionsLeft: 1,
    actions: { approve: ended, requestChanges: ended, reject: ended, retryPlanning: ended, recheck: ended, stop: ended },
  }, { state: 'rejected' })]);
  await expectState('Factory-managed', 'Plan rejected', 'stopped');
  await expect.element(page.getByRole('heading', { name: 'Plan v2 (v1: changes requested)' })).toBeVisible();
  expect(target.querySelectorAll('button')).toHaveLength(0);
});

it('reports a request that was not confirmed', async () => {
  const { posts } = show([runDetail({ actions: { ...settled, recheck: available } })], () => Promise.reject(new TypeError('Failed to fetch')));
  await button('Recheck').click();
  await expect.element(page.getByRole('alert')).toHaveTextContent("The request wasn't confirmed. Check the run before trying again.");
  expect(posts).toHaveLength(1);
});

it.each(['reading', 'acting'] as const)('hands an access problem while %s to onAccessLost', async (phase) => {
  const denied = () => Response.json({ code: 'ACCESS_DENIED' }, { status: 403 });
  const { onAccessLost } = show([phase === 'reading' ? denied() : runDetail({ actions: { ...settled, recheck: available } })], denied, true);
  if (phase === 'acting') await button('Recheck').click();
  await vi.waitFor(() => expect(onAccessLost).toHaveBeenCalledOnce());
  expect(accessProblem(onAccessLost.mock.calls[0]?.[0])).toBe('ACCESS_DENIED');
  expect(target.querySelector('[role="alert"]')).toBeNull();
});

it('renders Local SDK badge, role, model, and live states without links for factory_managed sessions', async () => {
  show([runDetail({
    pull: pr(91),
    sessions: [
      session('planner', 'completed', { id: 's-1', model: 'claude-sonnet-4.5', url: null }),
      session('implementer', 'queued', { id: 's-2', pieceId: 'p1', model: 'gpt-5', url: null }),
      session('implementer', 'in_progress', { id: 's-3', pieceId: 'p1', model: 'gpt-5', url: null }),
      session('reviewer', 'failed', { id: 's-4', pieceId: 'p1', model: 'claude-sonnet-4.5', url: null }),
      session('reviewer', 'timed_out', { id: 's-5', pieceId: 'p1', model: 'claude-sonnet-4.5', url: null }),
      session('resolver', 'cancelled', { id: 's-6', model: 'gpt-5-mini', url: null }),
    ],
    pieces: [piece('p1', 'Page cursor encoding', { state: 'implementing' })],
  }, { state: 'working', workMode: 'factory_managed' })]);
  await expect.element(page.getByRole('link', { name: 'PR #91' })).toHaveAttribute('href', 'https://github.com/org/repo/pull/91');
  const localList = page.getByRole('list', { name: 'Local SDK sessions' });
  await expect.element(localList).toBeVisible();
  expect(lines(localList.getByRole('listitem').elements())).toEqual([
    'Local SDK Planner claude-sonnet-4.5 ✓',
    'Local SDK Implementer for Page cursor encoding gpt-5 queued',
    'Local SDK Implementer for Page cursor encoding gpt-5 in progress',
    'Local SDK Reviewer for Page cursor encoding claude-sonnet-4.5 failed',
    'Local SDK Reviewer for Page cursor encoding claude-sonnet-4.5 timed out',
    'Local SDK Resolver gpt-5-mini cancelled',
  ]);
  expect(localList.getByRole('link').elements()).toHaveLength(0);
});

it('renders conflict recovery, visual evidence retry, and planning retry identically for factory_managed runs', async () => {
  const { posts } = show([runDetail({
    pull: pr(92),
    attention: { code: 'CONFLICT_CHECKS_FAILED', note: 'Local checks failed.' },
    actions: { ...settled, retryConflicts: available, retryVisualEvidence: available, retryPlanning: available },
  }, { state: 'needs_attention', workMode: 'factory_managed' })]);
  await expect.element(button('Re-launch with instructions')).toBeVisible();
  await expect.element(button('Retry with Copilot')).toBeVisible();
  await expect.element(button('Retry planning')).toBeVisible();
  await button('Re-launch with instructions').click();
  await page.getByLabelText(/Additional context for Copilot/).fill('Keep local changes.');
  await button('Re-launch conflict resolution').click();
  await button('Retry with Copilot').click();
  await button('Retry planning').click();
  await vi.waitFor(() => expect(posts).toHaveLength(3));
  expect(posts.map(({ body }) => (body as { action: string }).action)).toEqual([
    'retry_conflicts', 'retry_visual_evidence', 'retry_planning',
  ]);
});

it('shows factory_managed stop confirmation copy and Active local SDK sessions when stopping', async () => {
  const workingRun = runDetail({
    pieces: [piece('p1', 'Page cursor encoding', { state: 'implementing' })],
    sessions: [session('implementer', 'in_progress', { id: 's-1', pieceId: 'p1', model: 'gpt-5', url: null })],
  }, { state: 'working', workMode: 'factory_managed' });
  const stoppingRun = runDetail({
    pieces: [piece('p1', 'Page cursor encoding', { state: 'implementing' })],
    sessions: [
      session('planner', 'completed', { id: 's-0', model: 'claude-sonnet-4.5', url: null }),
      session('implementer', 'in_progress', { id: 's-1', pieceId: 'p1', model: 'gpt-5', url: null }),
    ],
    actions: { ...settled, stop: unavailable('ALREADY_STOPPING') },
  }, { state: 'stopping', workMode: 'factory_managed' });
  const { posts } = show([workingRun, stoppingRun]);

  await button('Stop run').click();
  const question = page.getByRole('group', {
    name: 'Stop this run? Active local SDK sessions will be aborted and the run workspace cleaned up.',
  });
  await expect.element(question).toBeVisible();
  await question.getByRole('button', { name: 'Stop run' }).click();
  await vi.waitFor(() => expect(posts).toEqual([{ url: '/api/runs/run-1/stop', body: { confirmed: true } }]));

  const live = page.getByRole('list', { name: 'Active local SDK sessions' });
  await expect.element(live).toBeVisible();
  expect(lines(live.getByRole('listitem').elements())).toEqual([
    'Local SDK Implementer for Page cursor encoding gpt-5 In progress',
  ]);
  expect(live.getByRole('link').elements()).toHaveLength(0);
  expect(target.textContent).not.toContain('Live sessions on GitHub');
});
