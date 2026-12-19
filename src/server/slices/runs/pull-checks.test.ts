import type SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiFailure } from '../../core/http/problems.js';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import { createRunEffects } from './store/run-effects.js';
import { createRunStore } from './store/store.js';
import { createEffectsRunner } from './effects-runner.js';
import { createFakePorts, seedRun } from './fake-ports.js';
import type { PhaseContext, WorkModeStrategy } from './phase.js';
import {
  approveHeldRuns,
  checkEvidenceCurrent,
  checksReady,
  gateNotes,
  hasUncoveredPending,
  holdVisualEvidence,
  observeChecks,
  readChecks,
  requiredChecksPassed,
  visualEvidenceProblem,
} from './pull-checks.js';
import { RunAccessLost, type Plan, type WorkflowRunInfo } from './types.js';

const unused = () => Promise.reject(new Error('pull-checks never calls workMode methods.'));
const workMode: WorkModeStrategy = { conflictResolution: true, start: unused, observe: unused, followUp: unused, retry: unused };

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function fixture() {
  const db = openMigratedTestDb();
  databases.push(db);
  const now = () => 1_000_000;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const ports = createFakePorts();
  ports.state.now = now;
  const run = seedRun(db, store, { workMode: 'github_managed' });
  ports.state.pulls.push({
    number: 50, url: 'https://github.com/org/repo/pull/50', headSha: 'head-1', headRef: 'copilot/pr',
    headRepoId: '7', baseRef: 'main', state: 'open', merged: false, draft: true, authorLogin: 'Copilot',
    files: [{ path: 'src/app.ts', previousPath: null }], complete: true, closingIssueNumbers: [42],
  });
  const ctx: PhaseContext = {
    run: store.run(run.id)!, ports, store, effects: createEffectsRunner({ effects, store, now }),
    workMode, now, newId: () => 'id-1', signal: undefined,
  };
  return { ctx, ports };
}

const heldRun = (id: string): WorkflowRunInfo => ({
  id, status: 'completed', conclusion: 'action_required', event: 'pull_request', headSha: 'head-1',
  pullNumbers: [50], url: null,
});

it('observes check state without taking the normal tick’s approval or persistence path', async () => {
  const { ctx, ports } = fixture();
  const head = 'head-1';
  const before = ctx.store.run(ctx.run.id);
  expect((await observeChecks(ports.github, head)).checks.state).toBe('none');
  ports.state.statuses.set(head, [{ context: 'external', state: 'success', url: null }]);
  expect((await observeChecks(ports.github, head)).checks.state).toBe('passed');
  ports.state.workflowRuns.push({ ...heldRun('1'), status: 'queued', conclusion: null });
  expect((await observeChecks(ports.github, head)).checks.state).toBe('pending');
  ports.state.checkRuns.set(head, [{ name: 'test', status: 'completed', conclusion: 'failure', url: null }]);
  expect((await observeChecks(ports.github, head)).checks.state).toBe('failed');
  ports.state.workflowRuns.push(heldRun('2'), { ...heldRun('3'), status: 'waiting', conclusion: null });
  const observed = await observeChecks(ports.github, head);
  expect(observed.checks).toEqual({
    state: 'awaiting_approval', passed: 1, total: 2, failing: [{ name: 'test', outcome: 'failure', url: null }],
  });
  expect(observed.held.map((run) => run.id)).toEqual(['2']);
  expect(observed.gated.map((run) => run.id)).toEqual(['3']);
  expect(ports.calls).not.toContain('github.approveWorkflowRun');
  expect(ctx.store.run(ctx.run.id)).toEqual(before);
});

it('does not approve a held workflow or record a partial result if a required listing fails', async () => {
  const { ctx, ports } = fixture();
  ctx.store.createPieces(ctx.run.id, {
    summary: 'Checks test.',
    pieces: [{ id: 'p1', title: 'Task', scope: 'Do work.', acceptanceChecks: ['Done'], dependsOn: [] }],
  });
  ports.state.workflowRuns.push(heldRun('901'));
  ports.fault('github.statuses', 'refuse', 'PROVIDER_ERROR');
  const piece = ctx.store.pieces(ctx.run.id)[0]!;
  await expect(readChecks(ctx, piece, ports.state.pulls[0]!)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  expect(ports.calls).not.toContain('github.approveWorkflowRun');
  expect(ctx.store.pieces(ctx.run.id)[0]).toEqual(piece);
});

it('stops approving held runs mid-loop when write permission is withdrawn', async () => {
  const { ctx, ports } = fixture();
  let calls = 0;
  const result = await approveHeldRuns(
    ctx, null, { number: 50, headSha: 'head-1' }, [heldRun('901'), heldRun('902')], [],
    () => (++calls) === 1,
  );
  expect(result).toEqual({ pending: true, gate: null, refused: false });
  expect(ports.calls.filter((call) => call === 'github.approveWorkflowRun')).toHaveLength(0);
});

it('keeps approval pending when approving a held workflow run ends uncertain', async () => {
  const { ctx, ports } = fixture();
  ports.fault('github.approveWorkflowRun', 'refuse', 'PROVIDER_ERROR');
  const result = await approveHeldRuns(ctx, null, { number: 50, headSha: 'head-1' }, [heldRun('901')], []);
  expect(result).toEqual({ pending: true, gate: null, refused: false });
});

it('leaves held runs pending without approving when the PR head moved on GitHub', async () => {
  const { ctx, ports } = fixture();
  ports.state.pulls[0]!.headSha = 'head-2';
  const result = await approveHeldRuns(ctx, null, { number: 50, headSha: 'head-1' }, [heldRun('901')], []);
  expect(result).toEqual({ pending: true, gate: null, refused: false });
  expect(ports.calls).not.toContain('github.approveWorkflowRun');
});

it('does not approve with an incomplete file count, retargeted PR or lost access to the listing', async () => {
  const { ctx, ports } = fixture();
  const pull = ports.state.pulls[0]!;
  const approve = () => approveHeldRuns(ctx, null, pull, [heldRun('901')], []);
  pull.changedFiles = 2;
  expect((await approve()).gate).toBe('workflow_approval');
  pull.changedFiles = 1;
  pull.baseRef = 'other';
  expect((await approve()).pending).toBe(true);
  pull.baseRef = 'main';
  vi.spyOn(ports.github, 'pullFiles').mockRejectedValueOnce(new RunAccessLost('REAUTH_REQUIRED'));
  await expect(approve()).rejects.toMatchObject({ code: 'REAUTH_REQUIRED' });
  vi.spyOn(ports.github, 'pullFiles').mockRejectedValueOnce(new ApiFailure('ACCESS_UNVERIFIED'));
  await expect(approve()).rejects.toMatchObject({ code: 'ACCESS_UNVERIFIED' });
  expect(ports.calls).not.toContain('github.approveWorkflowRun');
});

it('does not add visual evidence attention or activity when the run cannot transition', () => {
  const { ctx } = fixture();
  ctx.store.transition(ctx.run.id, ['planning'], 'stopping');
  const before = ctx.store.activity(ctx.run.id, 20);
  holdVisualEvidence(ctx, 'Missing screenshots.');
  expect(ctx.store.run(ctx.run.id)?.state).toBe('stopping');
  expect(ctx.store.activity(ctx.run.id, 20)).toEqual(before);
});

it('reports unreadable work items, stale pulls, renamed UI files, parent-inherited labels, and pullFiles failures in visualEvidenceProblem', async () => {
  const { ctx, ports } = fixture();
  const pull = ports.state.pulls[0]!;

  // 1. Missing parent issue fails closed.
  const savedIssue = ports.state.issues.pop()!;
  expect(await visualEvidenceProblem(ctx, pull)).toContain('Could not read the work item');
  ports.state.issues.push(savedIssue);

  // 2. Missing piece issue fails closed.
  expect(await visualEvidenceProblem(ctx, pull, 99)).toContain('Could not read the work item');

  // 3. Stale headSha or closed unmerged pull fails closed.
  expect(await visualEvidenceProblem(ctx, { ...pull, headSha: 'older-head' })).toContain('Could not validate visual evidence');
  pull.state = 'closed';
  expect(await visualEvidenceProblem(ctx, pull)).toContain('Could not validate visual evidence');
  pull.state = 'open';

  // 4. Renamed UI file in previousPath triggers UI/UX requirement; non-UI rename does not.
  pull.files = [{ path: 'src/server/a.ts', previousPath: 'src/server/b.ts' }];
  expect(await visualEvidenceProblem(ctx, pull)).toBeNull();
  pull.files = [{ path: 'src/server/old.ts', previousPath: 'src/web/Old.svelte' }];
  expect(await visualEvidenceProblem(ctx, pull)).toContain('## Before and after');
  pull.files = [{ path: 'src/app.ts', previousPath: null }];

  // 5. Piece with UI title inherits parent issue labels (both with labels array and undefined labels).
  const plan: Plan = {
    summary: 'Add dark mode dialog.',
    pieces: [{ id: 'p1', title: 'Add dark mode modal', scope: 'Modal styling.', acceptanceChecks: ['Works'], dependsOn: [] }],
  };
  ctx.store.createPieces(ctx.run.id, plan);
  ctx.store.updatePiece(ctx.run.id, 'p1', { issueNumber: 43, issueId: '100043', issueUrl: 'https://github.com/org/repo/issues/43' });
  ports.state.issues.push({ ...savedIssue, number: 43, id: '100043', url: 'https://github.com/org/repo/issues/43', labels: [] });
  savedIssue.labels = ['frontend'];
  expect(await visualEvidenceProblem(ctx, pull, 43)).toContain('## Before and after');
  delete (savedIssue as { labels?: string[] }).labels;
  expect(await visualEvidenceProblem(ctx, pull, 43)).toBeNull();

  // 6. pullFiles failures: engine failure (RATE_LIMITED) rethrows; non-engine ApiFailure or plain Error fails closed as incomplete.
  ports.fault('github.pullFiles', 'rate_limit');
  await expect(visualEvidenceProblem(ctx, pull)).rejects.toMatchObject({ code: 'RATE_LIMITED' });

  ports.fault('github.pullFiles', 'refuse', 'PROVIDER_ERROR');
  expect(await visualEvidenceProblem(ctx, pull)).toContain('reduce the pull request size');

  vi.spyOn(ports.github, 'pullFiles').mockRejectedValueOnce(new Error('network reset'));
  expect(await visualEvidenceProblem(ctx, pull)).toContain('reduce the pull request size');
});

it('records zero successes on a piece when all its checks were skipped or neutral', async () => {
  const { ctx, ports } = fixture();
  ctx.store.createPieces(ctx.run.id, {
    summary: 'Checks test.',
    pieces: [{ id: 'p1', title: 'Task', scope: 'Do work.', acceptanceChecks: ['Done'], dependsOn: [] }],
  });
  const pull = ports.state.pulls[0]!;
  ports.state.checkRuns.set(pull.headSha, [
    { name: 'optional', status: 'completed', conclusion: 'skipped', url: null },
    { name: 'analysis', status: 'completed', conclusion: 'neutral', url: null },
  ]);
  await readChecks(ctx, ctx.store.pieces(ctx.run.id)[0]!, pull);
  expect(ctx.store.pieces(ctx.run.id)[0]).toMatchObject({ checks: 'passed', checksPassed: 0, checksTotal: 2 });
});

it('records, preserves, and clears approval gates in readChecks()', async () => {
  const { ctx, ports } = fixture();
  const plan: Plan = {
    summary: 'Checks test.',
    pieces: [{ id: 'p1', title: 'Task', scope: 'Do work.', acceptanceChecks: ['Done'], dependsOn: [] }],
  };
  ctx.store.createPieces(ctx.run.id, plan);
  const pull = ports.state.pulls[0]!;

  // 1. Workflow file change + held run sets workflow_approval blocker and adds activity note.
  pull.files = [{ path: '.github/workflows/ci.yml', previousPath: null }];
  ports.state.workflowRuns.push(heldRun('901'));
  await readChecks(ctx, ctx.store.pieces(ctx.run.id)[0]!, { number: 50, headSha: 'head-1' });
  expect(ctx.store.pieces(ctx.run.id)[0]?.blocker).toBe('workflow_approval');
  expect(ctx.store.activity(ctx.run.id, 20).map(({ label }) => label)).toContain(gateNotes.workflow_approval);

  // 2. Clearing held runs removes the workflow_approval blocker without adding a note.
  ports.state.workflowRuns.length = 0;
  await readChecks(ctx, ctx.store.pieces(ctx.run.id)[0]!, { number: 50, headSha: 'head-1' });
  expect(ctx.store.pieces(ctx.run.id)[0]?.blocker).toBeNull();

  // 3. Refused approval sets workflow_approval without adding the gate note.
  const notesBeforeRefusal = ctx.store.activity(ctx.run.id, 50).length;
  pull.files = [{ path: 'src/app.ts', previousPath: null }];
  ports.state.workflowRuns.push(heldRun('902'));
  ports.fault('github.approveWorkflowRun', 'refuse', 'INVALID_REQUEST');
  await readChecks(ctx, ctx.store.pieces(ctx.run.id)[0]!, { number: 50, headSha: 'head-1' });
  expect(ctx.store.pieces(ctx.run.id)[0]?.blocker).toBe('workflow_approval');
  expect(ctx.store.activity(ctx.run.id, 50)).toHaveLength(notesBeforeRefusal);

  // 4. Non-gate blocker (effect_uncertain) is preserved when no approval gate applies.
  ports.state.workflowRuns.length = 0;
  ctx.store.updatePiece(ctx.run.id, 'p1', { blocker: 'effect_uncertain' });
  await readChecks(ctx, ctx.store.pieces(ctx.run.id)[0]!, { number: 50, headSha: 'head-1' });
  expect(ctx.store.pieces(ctx.run.id)[0]?.blocker).toBe('effect_uncertain');
});

it('skips visual evidence validation without calling GitHub when visualEvidenceEnabled is false', async () => {
  const { ctx, ports } = fixture();
  ports.state.pulls[0]!.files = [{ path: 'src/web/App.svelte', previousPath: null }];
  const issueSpy = vi.spyOn(ports.github, 'issue');
  const pull = await ports.github.pull(50);
  expect(await visualEvidenceProblem({ ...ctx, visualEvidenceEnabled: false }, pull!)).toBeNull();
  expect(issueSpy).not.toHaveBeenCalled();
});

it('evaluates requiredChecksPassed, hasUncoveredPending, checkEvidenceCurrent, and checksReady including testMerge fallback', async () => {
  const { ctx, ports } = fixture();
  const baseSha = '0'.repeat(40);
  const headSha = '1'.repeat(40);
  const mergeSha = '2'.repeat(40);
  ports.state.pulls[0]!.headSha = headSha;
  ports.state.pulls[0]!.baseSha = baseSha;
  ports.state.pulls[0]!.mergeCommitSha = mergeSha;

  expect(requiredChecksPassed(
    [{ context: 'ci', appId: null }, { context: 'sec', appId: 7 }],
    [
      { name: 'ci', status: 'completed', conclusion: 'success', appId: 1 },
      { name: 'sec', status: 'completed', conclusion: 'neutral', appId: 7 },
    ],
    [],
  )).toBe(true);
  expect(requiredChecksPassed(
    [{ context: 'sec', appId: 7 }],
    [{ name: 'sec', status: 'completed', conclusion: 'success', appId: 9 }],
    [],
  )).toBe(false);
  expect(requiredChecksPassed(
    [{ context: 'lint', appId: null }],
    [],
    [{ context: 'lint', state: 'success' }],
  )).toBe(true);

  expect(hasUncoveredPending(
    [{ context: 'ci', appId: null }],
    [{ name: 'ci', status: 'in_progress', appId: 1 }],
    [],
    [{ name: 'ci', status: 'completed', conclusion: 'success', appId: 1 }],
    [],
  )).toBe(false);
  expect(hasUncoveredPending(
    [{ context: 'ci', appId: null }],
    [{ name: 'other', status: 'in_progress', appId: 1 }],
    [],
    [{ name: 'ci', status: 'completed', conclusion: 'success', appId: 1 }],
    [],
  )).toBe(true);

  const pull = (await ports.github.pull(50))!;
  expect(checkEvidenceCurrent(pull, { state: 'passed', testMerge: null })).toBe(true);
  expect(checkEvidenceCurrent(pull, { state: 'passed', testMerge: { sha: mergeSha, headSha, baseSha } })).toBe(true);
  expect(checkEvidenceCurrent(pull, { state: 'passed', testMerge: { sha: '9'.repeat(40), headSha, baseSha } })).toBe(false);

  // Missing base branch returns base_missing
  const origBranch = ports.github.branch.bind(ports.github);
  vi.spyOn(ports.github, 'branch').mockResolvedValueOnce(null);
  expect(await checksReady(ctx, pull, ctx.now() + 60_000)).toEqual({ state: 'base_missing', testMerge: null });

  // Required check satisfied on test-merge commit returns passed with testMerge metadata
  ports.state.files.set(baseSha, new Map([['README.md', '# base']]));
  ports.state.files.set(headSha, new Map([['README.md', '# head']]));
  ports.state.files.set(mergeSha, new Map([['README.md', '# merged']]));
  ports.state.ancestry.set(mergeSha, new Set([headSha, baseSha]));
  ports.state.checkRuns.set(mergeSha, [
    { name: 'required-ci', status: 'completed', conclusion: 'success', url: null, appId: 10 },
  ]);
  vi.spyOn(ports.github, 'branch').mockImplementation(async (ref) => {
    const b = await origBranch(ref);
    return b ? { ...b, requiredChecks: [{ context: 'required-ci', appId: 10 }] } : null;
  });
  expect(await checksReady(ctx, pull, ctx.now() + 60_000)).toEqual({
    state: 'passed',
    testMerge: { sha: mergeSha, headSha, baseSha },
  });
});
