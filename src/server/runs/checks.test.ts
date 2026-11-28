import { expect, it } from 'vitest';
import { classifyChecks, heldRunsFor, isHeldRun, touchesWorkflows } from './checks.js';
import type { CheckRun, CommitStatus, WorkflowRunInfo } from './types.js';

const workflowRun = (patch: Partial<WorkflowRunInfo> = {}): WorkflowRunInfo => ({
  id: '9001', status: 'completed', conclusion: 'action_required', event: 'pull_request', headSha: 'head', pullNumbers: [61],
  url: 'https://github.com/octo/app/actions/runs/9001', ...patch,
});
const checkRun = (name: string, status: string, conclusion: string | null): CheckRun =>
  ({ name, status, conclusion, url: `https://github.com/octo/app/runs/${name}` });
const commitStatus = (context: string, state: CommitStatus['state']): CommitStatus =>
  ({ context, state, url: `https://ci.example/${context}` });

it.each([
  { status: 'completed', conclusion: 'action_required', event: 'pull_request' },
  { status: 'action_required', conclusion: null, event: 'push' },
])('holds a $event run that requires approval', (patch) => {
  expect(isHeldRun(workflowRun(patch))).toBe(true);
});

it('does not treat waiting runs as held', () => {
  expect(isHeldRun(workflowRun({ status: 'waiting', conclusion: null }))).toBe(false);
});

it("does not treat Copilot's own dynamic runs as held", () => {
  expect(isHeldRun(workflowRun({ event: 'dynamic' }))).toBe(false);
  expect(isHeldRun(workflowRun({ status: 'action_required', conclusion: null, event: 'dynamic' }))).toBe(false);
});

it('does not treat running or finished runs as held', () => {
  expect(isHeldRun(workflowRun({ status: 'in_progress', conclusion: null }))).toBe(false);
  expect(isHeldRun(workflowRun({ conclusion: 'success' }))).toBe(false);
});

it('keeps only the held runs on the PR head', () => {
  const runs = [
    workflowRun({ id: '1' }), workflowRun({ id: '2', headSha: 'older' }), workflowRun({ id: '3', conclusion: 'success' }),
    workflowRun({ id: '4', status: 'action_required', conclusion: null, event: 'push' }),
  ];
  expect(heldRunsFor(runs, 'head').map((run) => run.id)).toEqual(['1', '4']);
});

it('detects workflow changes by path or previous path, ignoring case', () => {
  expect(touchesWorkflows({
    files: [{ path: 'src/app.ts', previousPath: null }, { path: '.GitHub/Workflows/ci.yml', previousPath: null }], complete: true,
  })).toBe(true);
  expect(touchesWorkflows({ files: [{ path: 'ci/build.yml', previousPath: '.github/workflows/build.yml' }], complete: true })).toBe(true);
});

it('ignores files outside .github/workflows', () => {
  expect(touchesWorkflows({
    files: [
      { path: '.github/dependabot.yml', previousPath: null }, { path: 'docs/.github/workflows/example.yml', previousPath: null },
      { path: '.github/workflows-archive/old.yml', previousPath: '.github/workflow.yml' },
    ],
    complete: true,
  })).toBe(false);
});

it('treats an incomplete file list as touching workflows', () => {
  expect(touchesWorkflows({ files: [{ path: 'src/app.ts', previousPath: null }], complete: false })).toBe(true);
  expect(touchesWorkflows({ files: [], complete: false })).toBe(true);
});

it('awaits approval while a run is held, whatever the other checks say', () => {
  expect(classifyChecks({ checkRuns: [checkRun('lint', 'completed', 'failure')], statuses: [], heldRuns: 1 }).state)
    .toBe('awaiting_approval');
});

it.each(['failure', 'timed_out', 'cancelled', 'startup_failure', 'stale', 'action_required'])(
  'fails on a check run concluded %s and lists it', (conclusion) => {
    expect(classifyChecks({
      checkRuns: [checkRun('build', 'completed', 'success'), checkRun('test', 'completed', conclusion)], statuses: [], heldRuns: 0,
    })).toEqual({ state: 'failed', passed: 1, total: 2, failing: [{ name: 'test', url: 'https://github.com/octo/app/runs/test' }] });
  },
);

it.each(['error', 'failure'] as const)('fails on a commit status in %s and lists it', (state) => {
  expect(classifyChecks({ checkRuns: [], statuses: [commitStatus('ci/legacy', state)], heldRuns: 0 }))
    .toEqual({ state: 'failed', passed: 0, total: 1, failing: [{ name: 'ci/legacy', url: 'https://ci.example/ci/legacy' }] });
});

it('reports failures ahead of pending checks', () => {
  expect(classifyChecks({ checkRuns: [checkRun('test', 'in_progress', null)], statuses: [commitStatus('ci', 'failure')], heldRuns: 0 }).state)
    .toBe('failed');
});

it('is pending while a check run is unfinished or a status is pending', () => {
  expect(classifyChecks({ checkRuns: [checkRun('build', 'completed', 'success'), checkRun('test', 'queued', null)], statuses: [], heldRuns: 0 }))
    .toEqual({ state: 'pending', passed: 1, total: 2, failing: [] });
  expect(classifyChecks({ checkRuns: [], statuses: [commitStatus('ci', 'pending')], heldRuns: 0 }).state).toBe('pending');
});

it('reports no checks when nothing ran', () => {
  expect(classifyChecks({ checkRuns: [], statuses: [], heldRuns: 0 })).toEqual({ state: 'none', passed: 0, total: 0, failing: [] });
});

it('passes when every check succeeded, was neutral or was skipped', () => {
  expect(classifyChecks({
    checkRuns: [checkRun('build', 'completed', 'success'), checkRun('docs', 'completed', 'neutral'), checkRun('deploy', 'completed', 'skipped')],
    statuses: [commitStatus('ci', 'success')], heldRuns: 0,
  })).toEqual({ state: 'passed', passed: 4, total: 4, failing: [] });
});
