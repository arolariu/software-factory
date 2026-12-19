import { afterEach, expect, it, vi } from 'vitest';
import { ApiFailure } from '../../core/http/problems.js';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import { createGitHubRest } from '../../core/provider/github-rest.js';
import { createFakePorts, seedRun } from './fake-ports.js';
import { createGitHubPort } from './github/github-port.js';
import { reviewPath } from './instructions/document-contracts.js';
import type { VerdictV2 } from './instructions/verdict-v2.js';
import { readReviewEvidence, type ReviewEvidence } from './review-evidence.js';
import { createRunStore } from './store/store.js';
import type { CheckRun, CopilotReviewFeedback, FailureIdentity, RoundRecord } from './types.js';

const databases: ReturnType<typeof openMigratedTestDb>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
});

const path = 'tests/legacy.test.ts';
const source = 'import { value } from "../src/export";\nexpect(value).toBe(1);  \n';
const failed: CheckRun = {
  id: 71, appId: 5, name: 'legacy', status: 'completed', conclusion: 'failure', url: 'https://github.com/org/repo/runs/71',
};
const diagnostic: FailureIdentity = {
  checkRunId: 71, appId: 5, name: 'legacy', diagnosticDigest: 'd'.repeat(64), path, sourceRule: 'trailing_whitespace',
  location: { startLine: 2, endLine: 2, startColumn: null, endColumn: null },
};
const baseline = { ...diagnostic, checkRunId: 40 };

function fixture() {
  const db = openMigratedTestDb();
  databases.push(db);
  const store = createRunStore(db, () => 10_000);
  const { id } = seedRun(db, store, { workMode: 'github_managed' });
  const ports = createFakePorts();
  const { github, copilot, state } = ports;
  const { pullNumber } = copilot.openPull({ closes: 42, files: {
    [path]: source, 'src/legacy.ts': 'export const result = 0;', 'src/export.ts': 'export const value = 0;',
  } });
  const pull = state.pulls[0]!;
  const start = pull.headSha;
  const code = copilot.commit(pullNumber, { 'src/export.ts': 'export const value = 2;' });
  const verdict: VerdictV2 = {
    schemaVersion: 2, pieceId: 'export', round: 1, headSha: code, verdict: 'approve', findings: [],
    criteriaChecks: [
      { index: 1, status: 'pass', evidence: 'Checked result shape.' },
      { index: 2, status: 'pass', evidence: 'Checked result type.' },
    ],
  };
  const document = `# Review\n\nChecked export.\n\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``;
  const head = copilot.commit(pullNumber, { [reviewPath(42, 'export', 1)]: document });
  store.setPull(id, { number: pullNumber, headSha: head, url: pull.url });
  store.createPieces(id, {
    summary: 'Export value.',
    pieces: [{ id: 'export', title: 'Export', scope: 'One value.', acceptanceChecks: ['Shape', 'Type'], dependsOn: [] }],
  });
  const session = {
    runId: id, pieceId: 'export', workMode: 'github_managed' as const, model: 'auto',
    reasoningEffort: null, sessionId: null, pendingTurnId: null,
  };
  const implementation = store.addSession({ ...session, role: 'implementer', headSha: start, startsPiece: true });
  store.updateSession(implementation.id, { active: false });
  store.updatePiece(id, 'export', { state: 'in_review' });
  const reviewer = store.addSession({ ...session, role: 'reviewer', headSha: code });
  store.addRound({ runId: id, pieceId: 'export', headSha: code, reviewerSession: reviewer.id });
  store.updateSession(reviewer.id, { active: false });
  store.updateRound(id, 'export', 1, { state: 'posted', verdict });
  const run = store.run(id)!;
  const piece = store.pieces(id)[0]!;
  const round = store.rounds(id, 'export')[0]!;
  const native = (feedback: CopilotReviewFeedback[]) => {
    round.apiReviewStatus = 'completed';
    round.apiReviewProviderRef = 'RR_native';
    round.apiReviewHeadSha = head;
    round.apiReviewFindingCount = feedback.length;
    state.copilotReviews.push({ pullNumber, headSha: head, providerRef: 'RR_native', state: 'completed', findings: [], feedback });
  };
  const fail = () => {
    state.checkRuns.set(head, [failed]);
    state.failureEvidence.set(start, [baseline]);
    state.failureEvidence.set(head, [diagnostic]);
  };
  const read = (sha: string | null = store.reviewControl(id, 'export')!.pieceStartSha) =>
    readReviewEvidence(github, run, piece, round, sha);
  return { store, ports, github, state, run, piece, round, verdict, pull, start, head, code, fail, native, read };
}

function current(result: ReviewEvidence) {
  if (result.kind !== 'current') throw new Error(result.reason);
  return result;
}

it('checks the start of this piece, not the default branch or the code-only head, and retains both provider references', async () => {
  const f = fixture();
  f.fail();
  f.state.branchHeads.set('main', 'e'.repeat(40));
  const result = current(await f.read());
  expect(result).toMatchObject({
    reviewedSha: f.code, headSha: f.head, verdict: f.verdict, feedback: [], onlyUnrelatedFailures: true,
    unrelated: [{ name: 'legacy', url: failed.url }],
    checks: { state: 'failed', failing: [{
      name: 'legacy', url: failed.url, outcome: 'failure',
      unrelated: { beforeRef: `${f.start}:40`, afterRef: `${f.head}:71` },
    }] },
  });
  expect(result.digest).toMatch(/^[a-f0-9]{64}$/);
  expect(f.ports.calls).not.toContain('github.branch');
});

it.each([
  { appId: 6 }, { path: 'tests/other.test.ts' }, { diagnosticDigest: 'e'.repeat(64) },
  { location: { ...diagnostic.location, startLine: 1 } },
  { location: { ...diagnostic.location, startColumn: 1, endColumn: 3 } },
  { checkRunId: 71 },
])('same check name is not a baseline (%#)', async (patch) => {
  const f = fixture();
  f.fail();
  f.state.failureEvidence.set(f.start, [{ ...baseline, ...patch }]);
  const result = current(await f.read());
  expect(result.onlyUnrelatedFailures).toBe(false);
  expect(result.unrelated).toEqual([]);
});

it('requires every implicated input and diagnostic, not one shared annotation in a changing set', async () => {
  const f = fixture();
  f.fail();
  const second: FailureIdentity = {
    ...diagnostic, path: 'src/legacy.ts', sourceRule: 'missing_final_newline',
    location: { ...diagnostic.location, startLine: 1, endLine: 1 },
  };
  f.state.failureEvidence.set(f.head, [second, diagnostic]);
  expect(current(await f.read()).onlyUnrelatedFailures).toBe(false);
  f.state.failureEvidence.set(f.start, [baseline, { ...second, checkRunId: 40 }]);
  const proof = current(await f.read());
  expect(proof.onlyUnrelatedFailures).toBe(true);
  f.state.failureEvidence.get(f.head)!.reverse();
  expect(current(await f.read()).digest).toBe(proof.digest);
  for (const sha of [f.code, f.head]) f.state.files.get(sha)!.set(second.path, 'export const result = 3;');
  expect(current(await f.read()).onlyUnrelatedFailures).toBe(false);
});

it('requires independent source proof for every diagnostic, including its precise line and columns', async () => {
  const f = fixture();
  f.fail();
  const proof = async (item: FailureIdentity) => {
    f.state.failureEvidence.set(f.start, [{ ...item, checkRunId: 40 }]);
    f.state.failureEvidence.set(f.head, [item]);
    return current(await f.read()).onlyUnrelatedFailures;
  };
  const unknown = { ...diagnostic };
  delete unknown.sourceRule;
  expect(await proof(unknown)).toBe(false);
  expect(await proof({ ...diagnostic, sourceRule: 'missing_final_newline' })).toBe(false);
  expect(await proof({ ...diagnostic, location: { ...diagnostic.location, startLine: 1, endLine: 1 } })).toBe(false);
  expect(await proof({ ...diagnostic, location: { ...diagnostic.location, startColumn: 1, endColumn: 2 } })).toBe(false);
  expect(await proof({ ...diagnostic, location: { ...diagnostic.location, startColumn: 23, endColumn: 24 } })).toBe(true);
});

it('does not infer a baseline from unavailable, partial, stale or ambiguous proof', async () => {
  const f = fixture();
  f.fail();
  f.native([]);
  const noProof = async () => expect(current(await f.read()).onlyUnrelatedFailures).toBe(false);
  expect(current(await f.read(null)).onlyUnrelatedFailures).toBe(false);
  expect(current(await f.read(f.head)).onlyUnrelatedFailures).toBe(false);
  f.ports.fault('github.failureEvidence', 'refuse', 'PROVIDER_ERROR');
  await noProof();
  f.state.failureEvidence.set(f.start, []);
  await noProof();
  f.state.failureEvidence.set(f.start, [baseline, { ...baseline, checkRunId: 41 }]);
  await noProof();
  f.state.failureEvidence.set(f.start, [baseline]);
  f.state.failureEvidence.set(f.head, [{ ...diagnostic, checkRunId: 72 }]);
  await noProof();
  f.state.failureEvidence.set(f.head, [diagnostic]);
  f.state.checkRuns.set(f.head, [failed, { ...failed, id: 72, appId: 7 }]);
  await noProof();
  f.state.checkRuns.set(f.head, [failed]);
  vi.spyOn(f.github, 'compareAncestry').mockResolvedValueOnce('diverged');
  await noProof();
  vi.spyOn(f.github, 'compare')
    .mockResolvedValueOnce({ complete: false, files: [] })
    .mockResolvedValueOnce({ complete: true, files: [{ path: 'old.ts', previousPath: path }] })
    .mockResolvedValueOnce({ complete: true, files: [{ path: '.github/workflows/job.yml', previousPath: null }] });
  await noProof();
  await noProof();
  await noProof();
  vi.spyOn(f.github, 'fileForScan')
    .mockResolvedValueOnce({ status: 'unavailable' })
    .mockResolvedValueOnce({ status: 'missing' });
  await noProof();
  f.state.files.get(f.start)!.delete(path);
  f.state.files.get(f.head)!.delete(path);
  await noProof();
  delete f.github.failureEvidence;
  await noProof();
});

it('keeps a new failure actionable and never classifies a commit status by its name', async () => {
  const f = fixture();
  f.fail();
  f.state.checkRuns.set(f.head, [failed, { ...failed, name: 'new', id: 72 }]);
  const mixed = current(await f.read());
  expect(mixed.onlyUnrelatedFailures).toBe(false);
  expect(mixed.unrelated).toEqual([{ name: 'legacy', url: failed.url }]);
  expect(mixed.checks.failing).toHaveLength(2);
  f.state.statuses.set(f.head, [{ state: 'error', context: 'legacy', url: failed.url }]);
  expect(current(await f.read()).unrelated).toEqual([]);
  f.state.checkRuns.clear();
  f.ports.calls.length = 0;
  const status = current(await f.read());
  expect(status.onlyUnrelatedFailures).toBe(false);
  expect(status.checks.failing).toEqual([{ name: 'legacy', outcome: 'error', url: failed.url }]);
  expect(f.ports.calls).not.toContain('github.failureEvidence');
});

it('does not silently pass an unknown result or disclose only part of an oversized failure list', async () => {
  const f = fixture();
  for (const conclusion of [null, 'unknown']) {
    f.state.checkRuns.set(f.head, [{ ...failed, conclusion }]);
    expect((await f.read()).kind).toBe('unavailable');
  }
  f.state.checkRuns.set(f.head, Array.from({ length: 101 }, (_, i) => ({ ...failed, id: i + 1, name: `test-${i}` })));
  expect((await f.read()).kind).toBe('unavailable');
  f.state.checkRuns.set(f.head, [{ ...failed, name: 'x'.repeat(301) }]);
  expect((await f.read()).kind).toBe('unavailable');
  const url = `https://ci.example/${'x'.repeat(1_900)}`;
  f.state.checkRuns.set(f.head, Array.from({ length: 50 }, (_, i) => ({ ...failed, id: i + 1, name: `test-${i}`, url })));
  expect((await f.read()).kind).toBe('unavailable');
  f.state.checkRuns.set(f.head, [{ ...failed, url: 'javascript:invalid' }]);
  expect(current(await f.read()).checks.failing).toEqual([{ name: 'legacy', outcome: 'failure', url: null }]);
});

it('will not prove a changed assertion or an ambiguous or invalid location even for a matching app', async () => {
  const f = fixture();
  f.fail();
  for (const sha of [f.code, f.head]) f.state.files.get(sha)!.set(path, 'changed();\nexpect(value).toBe(2);  \n');
  expect(current(await f.read()).onlyUnrelatedFailures).toBe(false);
  for (const sha of [f.code, f.head]) f.state.files.get(sha)!.set(path, source);
  for (const location of [
    { ...diagnostic.location, startLine: 0 }, { ...diagnostic.location, endLine: 7 },
    { ...diagnostic.location, startColumn: 999, endColumn: 1_000 },
  ]) {
    f.state.failureEvidence.set(f.start, [{ ...baseline, location }]);
    f.state.failureEvidence.set(f.head, [{ ...diagnostic, location }]);
    expect(current(await f.read()).onlyUnrelatedFailures).toBe(false);
  }
  f.state.failureEvidence.set(f.start, [{ ...baseline, diagnosticDigest: '' }]);
  f.state.failureEvidence.set(f.head, [{ ...diagnostic, diagnosticDigest: '' }]);
  expect(current(await f.read()).onlyUnrelatedFailures).toBe(false);
});

it('does not read unbounded source paths or classify an uncheckable input as unchanged', async () => {
  const f = fixture();
  f.fail();
  const paths = Array.from({ length: 11 }, (_, i) => `src/file-${i}.ts`);
  f.state.failureEvidence.set(f.start, paths.map((path) => ({ ...baseline, path })));
  f.state.failureEvidence.set(f.head, paths.map((path) => ({ ...diagnostic, path })));
  expect(current(await f.read()).onlyUnrelatedFailures).toBe(false);
  expect(f.ports.calls).not.toContain('github.fileForScan');
  f.fail();
  vi.spyOn(f.github, 'fileForScan').mockResolvedValueOnce({ status: 'text', text: 'different input' });
  expect(current(await f.read()).onlyUnrelatedFailures).toBe(false);
});

it('binds the digest to the actual check identity, outcome and diagnostics even without a usable baseline', async () => {
  const f = fixture();
  f.fail();
  const digest = async () => current(await f.read(null)).digest;
  const before = await digest();
  f.state.failureEvidence.set(f.head, [{ ...diagnostic, diagnosticDigest: 'e'.repeat(64) }]);
  expect(await digest()).not.toBe(before);
  f.state.failureEvidence.clear();
  const noAnnotations = await digest();
  f.state.checkRuns.set(f.head, [{ ...failed, appId: 7 }]);
  expect(await digest()).not.toBe(noAnnotations);
  f.state.checkRuns.set(f.head, [{ ...failed, conclusion: 'timed_out' }]);
  expect(await digest()).not.toBe(noAnnotations);
});

it('reads native feedback on the API head and the verdict on the code head with no approvals, model requests or writes', async () => {
  const f = fixture();
  const feedback: CopilotReviewFeedback[] = [{ source: 'inline_comment', path, line: 2, body: 'Check the export.' }];
  f.native(feedback);
  f.state.workflowRuns.push({
    id: '91', status: 'completed', conclusion: 'action_required', event: 'pull_request', headSha: f.head,
    pullNumbers: [f.pull.number], url: null,
  });
  const observed = vi.spyOn(f.github, 'observeCopilotReview');
  const before = f.store.run(f.run.id);
  const result = current(await f.read());
  expect(result.verdict).toEqual(f.verdict);
  expect(result.feedback).toEqual(feedback);
  expect(result.checks.state).toBe('awaiting_approval');
  expect(observed).toHaveBeenCalledWith({ pullNumber: f.pull.number, headSha: f.head, providerRef: 'RR_native' });
  const approvals = f.ports.calls.filter((name) => name === 'github.approveWorkflowRun').length;
  const modelRequests = f.ports.calls.filter((name) => /requestCopilot|sessions\.|tasks\./.test(name)).length;
  const writes = f.ports.calls.filter((name) => !/^github\.(?:pull|observeCopilotReview|checkRuns|statuses|workflowRuns)$/.test(name)).length;
  expect(approvals + modelRequests + writes).toBe(0);
  expect(f.store.run(f.run.id)).toEqual(before);
});

it.each([
  'no review', 'pending', 'missing item', 'more items', 'wrong head', 'wrong reference', 'blank feedback',
  'missing head', 'missing reference', 'unknown count', 'skipped', 'malformed',
] as const)('a native count is not proof: %s', async (cause) => {
  const f = fixture();
  const feedback: CopilotReviewFeedback[] = [{ source: 'review_body', body: 'Check A.' }, { source: 'pull_comment', body: 'Check B.' }];
  f.native(feedback);
  const observe = vi.spyOn(f.github, 'observeCopilotReview');
  const complete = { status: 'completed' as const, headSha: f.head, providerRef: 'RR_native', findings: [], feedback };
  if (cause === 'no review') f.state.copilotReviews.length = 0;
  if (cause === 'pending') f.state.copilotReviews[0]!.state = 'pending';
  if (cause === 'missing item') feedback.pop();
  if (cause === 'more items') feedback.push({ source: 'pull_comment', body: 'Check C.' });
  if (cause === 'wrong head') observe.mockResolvedValueOnce({ ...complete, headSha: f.code });
  if (cause === 'wrong reference') observe.mockResolvedValueOnce({ ...complete, providerRef: 'RR_other' });
  if (cause === 'blank feedback') feedback[0]!.body = ' ';
  if (cause === 'missing head') f.round.apiReviewHeadSha = null;
  if (cause === 'missing reference') f.round.apiReviewProviderRef = null;
  if (cause === 'unknown count') f.round.apiReviewFindingCount = null;
  if (cause === 'skipped') observe.mockResolvedValueOnce({ status: 'skipped', reason: 'UNAVAILABLE' });
  if (cause === 'malformed') f.round.apiReviewStatus = 'skipped';
  expect((await f.read()).kind).not.toBe('current');
  expect(f.ports.calls).not.toContain('github.requestCopilotReview');
});

it('propagates native review rate limits and the provider backoff instead of losing them as missing evidence', async () => {
  const f = fixture();
  f.native([]);
  vi.spyOn(f.github, 'observeCopilotReview').mockResolvedValueOnce({ status: 'retry', reason: 'RATE_LIMITED', retryAfter: 93 });
  await expect(f.read()).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter: 93 });
  expect(f.ports.calls).not.toContain('github.requestCopilotReview');
});

it('does not treat a pending fallback as a clean review or re-request a terminally skipped fallback', async () => {
  const f = fixture();
  f.round.apiReviewStatus = 'pending';
  expect((await f.read()).kind).toBe('unavailable');
  f.round.apiReviewStatus = 'skipped';
  expect(current(await f.read()).feedback).toEqual([]);
  expect(f.ports.calls).not.toContain('github.requestCopilotReview');
});

it.each(['REVIEW_FEEDBACK_TOO_LARGE', `FEEDBACK_${'0'.repeat(64)}`])(
  'does not take a skipped or absent fallback with an established marker as clean: %s', async (apiReviewReason) => {
    const f = fixture();
    f.round.apiReviewReason = apiReviewReason;
    for (const status of ['skipped', null] as const) {
      f.round.apiReviewStatus = status;
      expect((await f.read()).kind).toBe('unavailable');
    }
  },
);

it('does not attach an orphaned native reference to the current document head', async () => {
  const f = fixture();
  f.round.apiReviewProviderRef = 'RR_prior';
  expect((await f.read()).kind).toBe('unavailable');
  expect(f.ports.calls).not.toContain('github.observeCopilotReview');
});

it('does not return current native evidence when inline findings are missing from the feedback', async () => {
  const f = fixture();
  f.native([]);
  f.state.copilotReviews[0]!.findings.push({ severity: 'high', path, summary: 'Missing row.', suggestion: 'Check parser.' });
  expect((await f.read()).kind).toBe('unavailable');
});

it('distinguishes a fully observed failure from one with other checks still to come', async () => {
  const f = fixture();
  f.fail();
  const settled = current(await f.read());
  expect(settled.checks.state).toBe('failed');
  f.state.workflowRuns.push({
    id: '42', status: 'queued', event: 'push', conclusion: null, headSha: f.head, pullNumbers: [], url: null,
  });
  const running = current(await f.read());
  expect(running.checks.state).toBe('failed');
  expect(running.checksPending).toBe(true);
  expect(running.digest).not.toBe(settled.digest);
  f.state.workflowRuns.length = 0;
  f.state.statuses.set(f.head, [{ context: 'external', state: 'pending', url: null }]);
  expect(current(await f.read()).checksPending).toBe(true);
});

it('preserves the digest across reorderings, not changed evidence, suggestions or feedback', async () => {
  const f = fixture();
  f.fail();
  const feedback: CopilotReviewFeedback[] = [{ source: 'review_body', body: 'Check A.' }, { source: 'pull_comment', body: 'Check B.' }];
  f.native(feedback);
  expect(current(await f.read()).onlyUnrelatedFailures).toBe(false);
  f.round.verdict = f.verdict;
  f.verdict.verdict = 'changes_requested';
  f.verdict.criteriaChecks[0]!.status = 'fail';
  f.verdict.findings.push(
    { path, severity: 'medium', summary: 'Missing shape.', suggestion: 'Check shape.', criterionIndex: 1 },
    { path: 'src/export.ts', severity: 'high', summary: 'Bad fallback.', suggestion: 'Return a value.', line: 1 },
  );
  f.state.checkRuns.get(f.head)!.push({ ...failed, id: 72, name: 'lint' });
  f.state.statuses.set(f.head, [{ context: 'a', state: 'error', url: null }, { context: 'b', state: 'failure', url: null }]);
  const digest = async () => current(await f.read()).digest;
  const original = await digest();
  feedback.reverse();
  f.verdict.criteriaChecks.reverse();
  f.verdict.findings.reverse();
  f.state.checkRuns.get(f.head)!.reverse();
  f.state.statuses.get(f.head)!.reverse();
  expect(await digest()).toBe(original);
  f.verdict.criteriaChecks[0]!.evidence = 'Changed.';
  const changedCriterion = await digest();
  expect(changedCriterion).not.toBe(original);
  f.verdict.findings[0]!.suggestion = 'Changed.';
  const changedFinding = await digest();
  expect(changedFinding).not.toBe(changedCriterion);
  feedback[0]!.body = 'Changed.';
  expect(await digest()).not.toBe(changedFinding);
});

it('rejects foreign, absent, malformed or mismatched verdicts and unbound native references', async () => {
  const f = fixture();
  const mismatches: Partial<RoundRecord>[] = [
    { runId: 'other' }, { pieceId: 'other' }, { state: 'discarded' }, { verdict: null }, { attempt: 2 },
    { verdict: { ...f.verdict, headSha: f.head } }, { verdict: { ...f.verdict, criteriaChecks: [] } },
    { verdict: { verdict: 'changes_requested', findings: [] } },
    { apiReviewStatus: 'completed', apiReviewHeadSha: f.code, apiReviewProviderRef: 'RR_wrong', apiReviewFindingCount: 1 },
  ];
  for (const patch of mismatches) {
    expect((await readReviewEvidence(f.github, f.run, f.piece, { ...f.round, ...patch }, f.start)).kind).not.toBe('current');
  }
  f.run.pull = null;
  expect((await f.read()).kind).toBe('unavailable');
});

it('recovers the validated original document for an older native placeholder, never the placeholder itself', async () => {
  const f = fixture();
  f.native([{ source: 'review_body', body: 'Check fallback.' }]);
  f.round.verdict = { verdict: 'changes_requested', findings: [] };
  expect(current(await f.read()).verdict).toEqual(f.verdict);
  f.state.files.get(f.head)!.delete(reviewPath(42, 'export', 1));
  expect((await f.read()).kind).toBe('unavailable');
});

it.each(['posted', 'concluded'] as const)('rejects a %s review when the saved and live heads include later code', async (state) => {
  const f = fixture();
  f.store.updateRound(f.run.id, f.piece.pieceId, 1, { state });
  const headSha = f.ports.copilot.commit(f.pull.number, { 'src/export.ts': 'export const value = 3;' });
  f.store.setPull(f.run.id, { number: f.pull.number, url: f.pull.url, headSha });
  const result = await readReviewEvidence(f.github, f.store.run(f.run.id)!, f.piece,
    f.store.rounds(f.run.id, f.piece.pieceId)[0]!, f.start);
  expect(result.kind).toBe('stale');
  expect(f.ports.calls).not.toContain('github.checkRuns');
});

it('requires a complete review-only handoff with the original verdict when no native head was saved', async () => {
  const f = fixture();
  const file = reviewPath(42, 'export', 1);
  vi.spyOn(f.github, 'compareAncestry').mockResolvedValueOnce('diverged');
  expect((await f.read()).kind).toBe('unavailable');
  vi.spyOn(f.github, 'compare')
    .mockResolvedValueOnce({ complete: false, files: [{ path: file, previousPath: null }] })
    .mockResolvedValueOnce({ complete: true, files: [{ path: file, previousPath: 'src/export.ts' }] });
  expect((await f.read()).kind).toBe('unavailable');
  expect((await f.read()).kind).toBe('stale');
  vi.spyOn(f.github, 'fileAt').mockResolvedValueOnce(null);
  expect((await f.read()).kind).toBe('unavailable');
  f.round.verdict!.criteriaChecks!.reverse();
  expect((await f.read()).kind).toBe('current');
  f.round.verdict!.criteriaChecks![0]!.evidence = 'Different result.';
  expect((await f.read()).kind).toBe('stale');
});

it('checks the live PR before and after all observations, including the optional baseline read', async () => {
  const f = fixture();
  f.fail();
  const read = f.github.failureEvidence!;
  vi.spyOn(f.github, 'failureEvidence').mockImplementation(async (sha) => {
    if (sha === f.start) f.pull.headSha = 'c'.repeat(40);
    return read(sha);
  });
  expect((await f.read()).kind).toBe('stale');
  expect((await f.read()).kind).toBe('stale');
  f.pull.headSha = f.head;
  f.pull.baseRef = 'other';
  expect((await f.read()).kind).toBe('stale');
  f.state.pulls.length = 0;
  expect((await f.read()).kind).toBe('unavailable');
});

it('distinguishes incomplete checks from rate limits, lost grants and unexpected failures', async () => {
  const f = fixture();
  f.ports.fault('github.statuses', 'refuse', 'PROVIDER_ERROR');
  expect((await f.read()).kind).toBe('unavailable');
  f.ports.fault('github.checkRuns', 'reauth');
  await expect(f.read()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  f.fail();
  f.ports.fault('github.failureEvidence', 'rate_limit');
  await expect(f.read()).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  vi.spyOn(f.github, 'workflowRuns').mockRejectedValueOnce(new TypeError('Unexpected'));
  await expect(f.read()).rejects.toBeInstanceOf(TypeError);
  vi.spyOn(f.github, 'pull').mockRejectedValueOnce(new ApiFailure('ACCESS_DENIED'));
  await expect(f.read()).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
});

it.each([
  { message: 'Trailing spaces not allowed.', verified: true },
  { message: 'Newline required at end of file but not found.', file: 'src/legacy.ts', verified: true },
  { message: 'Command failed with exit code 1', verified: false },
  { message: 'Test suite did not pass.', verified: false },
  { message: 'Expected 1; received 0.', verified: false },
])('uses repository-grant HTTP evidence only for verifiable inputs, not unchanged wrappers (%#)', async ({ message, file, verified }) => {
  const f = fixture();
  const review = reviewPath(42, 'export', 1);
  const fetcher = vi.fn<typeof fetch>(async (url, options) => {
    if (options?.method !== 'GET') throw new Error('Unexpected provider mutation');
    const { pathname, searchParams } = new URL(String(url));
    const before = pathname.includes(f.start);
    if (pathname.endsWith('/pulls/43')) return Response.json({
      number: 43, html_url: f.pull.url, state: 'open', head: { sha: f.head, ref: f.pull.headRef, repo: { id: 7 } },
      base: { ref: 'main' },
    });
    if (pathname.endsWith('/actions/runs')) return Response.json({ workflow_runs: [], total_count: 0 });
    if (pathname.endsWith('/status')) return Response.json({ sha: f.head, statuses: [], total_count: 0 });
    if (pathname.endsWith('/check-runs')) return Response.json({ total_count: 1, check_runs: [{
      id: before ? 40 : 71, name: 'legacy', status: 'completed', conclusion: 'failure', app: { id: 5 },
      head_sha: before ? f.start : f.head, output: { annotations_count: 1 },
    }] });
    if (pathname.endsWith('/annotations')) return Response.json([{
      path: file ?? path, start_line: file ? 1 : 2, end_line: file ? 1 : 2, message, annotation_level: 'failure',
    }]);
    if (pathname.endsWith(`/compare/${f.code}...${f.head}`)) return Response.json({
      status: 'ahead', files: [{ filename: review }],
    });
    if (pathname.endsWith(`/compare/${f.start}...${f.head}`)) return Response.json({
      status: 'ahead', files: [{ filename: 'src/export.ts' }, { filename: review }],
    });
    for (const target of [review, file ?? path]) {
      const text = f.state.files.get(searchParams.get('ref')!)?.get(target);
      if (text && pathname.endsWith(`/contents/${target}`)) {
        return Response.json({ type: 'file', encoding: 'base64', content: Buffer.from(text).toString('base64') });
      }
    }
    throw new Error('Unexpected provider read');
  });
  const github = createGitHubPort({ rest: createGitHubRest({ token: 'offline', fetcher }), owner: 'org', name: 'repo', repoId: '7' });
  const result = current(await readReviewEvidence(github, f.run, f.piece, f.round, f.start));
  expect(result.onlyUnrelatedFailures).toBe(verified);
  expect(result.checks.failing[0]?.unrelated).toEqual(verified ? { beforeRef: `${f.start}:40`, afterRef: `${f.head}:71` } : undefined);
  expect(JSON.stringify(result).includes(message)).toBe(false);
  expect(fetcher.mock.calls.some(([url]) => String(url).includes('/logs'))).toBe(false);
});
