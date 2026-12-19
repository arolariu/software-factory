import type SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLeaseCoordinator } from '../../../runners/lease-coordinator.js';
import { createByocLeaseStore } from '../../../runners/leases.js';
import type { ByocLeaseRecord, NewByocLeaseInput } from '../../../runners/module.js';
import { createByocBuiltinTools } from '../../../runners/tools.js';
import { openMigratedTestDb } from '../../../../core/persistence/test-db.test-helper.js';
import { createRunsByocBridge } from '../../byoc-bridge.js';
import { createRunEffects } from '../../store/run-effects.js';
import { createRunStore } from '../../store/store.js';
import { createEffectsRunner } from '../../effects-runner.js';
import { createRunEngine } from '../../engine/engine.js';
import { createFakePorts, fakeBaseMainSha, seedRun } from '../../fake-ports.js';
import type { PhaseContext } from '../../phase.js';
import { RunAccessLost, type Plan, type PullInfo } from '../../types.js';
import { byocBranchName, type ByocPhaseContext, type ByocRuntimePort } from './context.js';
import { byocPieces } from './pieces.js';
import { recheckScope } from '../../phase-handoffs.js';
import { readReviewEvidence } from '../../review-evidence.js';

const databases: SQLite.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

const runnerId = '11111111-1111-4111-8111-111111111111';

const approvedPlan: Plan = {
  schemaVersion: 2,
  issueNumber: 42,
  summary: 'Implement cursor pagination.',
  goal: 'Encode pagination cursor.',
  nonGoals: ['No UI changes.'],
  constraints: ['Keep API backward compatible.'],
  risks: [{ risk: 'Invalid cursor.', mitigation: 'Validate cursor format.' }],
  pieces: [
    {
      id: 'p1',
      title: 'Cursor encoding',
      scope: 'Implement base64url cursor.',
      targetPaths: ['src/cursor.ts'],
      acceptanceChecks: ['Pages 10k rows'],
      verification: ['npm test'],
      dependsOn: [],
      visualEvidenceRequired: false,
    },
  ],
};

function reviewMarkdown(input: {
  pieceId: string;
  round: number;
  headSha: string;
  verdict: 'approve' | 'changes_requested';
}) {
  return [
    '# Review',
    '## Summary',
    input.verdict === 'approve' ? 'Approved.' : 'Needs fixes.',
    '## Verdict',
    `\`\`\`json\n${JSON.stringify({
      schemaVersion: 2,
      pieceId: input.pieceId,
      round: input.round,
      headSha: input.headSha,
      verdict: input.verdict,
      criteriaChecks: [
        {
          index: 1,
          status: input.verdict === 'approve' ? 'pass' : 'fail',
          evidence: 'Checked cursor implementation.',
        },
      ],
      findings:
        input.verdict === 'approve'
          ? []
          : [
              {
                severity: 'high',
                criterionIndex: 1,
                path: 'src/cursor.ts',
                line: 10,
                summary: 'Missing bounds check',
                suggestion: 'Validate decoded offset.',
              },
            ],
    })}\n\`\`\``,
  ].join('\n\n');
}

async function makeFixture() {
  const db = openMigratedTestDb();
  databases.push(db);
  let clock = 200_000;
  const now = () => clock;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const runner = createEffectsRunner({ effects, store, now });
  const ports = createFakePorts();
  ports.state.now = now;

  db.exec(`
    INSERT INTO users VALUES ('alice');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','alice','github','github.com','14');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','5','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn','repo','alice','identity',1);
    INSERT INTO runners (id,user_id,name,public_key,platform,arch,version,protocol_version,state,is_default,capacity,created_at,updated_at)
      VALUES ('${runnerId}','alice','dev-box','pk-1','linux','x64','1.0.0',1,'paired',1,2,1,1);
  `);

  const run = seedRun(db, store, { workMode: 'byoc', runnerId });
  const branch = byocBranchName(42, run.id);
  const planSha = 'a'.repeat(40);
  ports.state.files.set(fakeBaseMainSha, new Map([['README.md', '# repo']]));
  ports.state.files.set(
    planSha,
    new Map([
      ['README.md', '# repo'],
      ['docs/plans/issue-42/plan.md', '# plan'],
    ]),
  );
  ports.state.branchHeads.set(branch, planSha);
  const pull = await ports.github.createPull({
    title: run.title,
    body: 'Closes #42',
    head: branch,
    base: 'main',
    draft: true,
  });
  store.setPull(run.id, { number: pull.number, url: pull.url, headSha: planSha, draft: true });
  store.appendRevision(run.id, approvedPlan, { headSha: planSha, outsideFiles: 0 });
  store.decideRevision(run.id, 1, 'approve', null);
  store.createPieces(run.id, approvedPlan);
  store.transition(run.id, ['planning'], 'working');

  const leases = new Map<string, ByocLeaseRecord>();
  let leaseSeq = 0;

  const byoc: ByocRuntimePort = {
    enqueueLease: vi.fn((input: NewByocLeaseInput): ByocLeaseRecord => {
      const id = `lease-${++leaseSeq}`;
      const record: ByocLeaseRecord = {
        id,
        runId: input.runId,
        sessionRowId: input.sessionRowId,
        runnerId: input.runnerId,
        epoch: 1,
        role: input.role,
        passKind: input.passKind,
        state: 'queued',
        offer: input.offer,
        lastAckedSeq: 0,
        resultSha: null,
        errorCode: null,
        errorCategory: null,
        errorNote: null,
        consecutiveDeclines: 0,
        offeredAt: null,
        acceptedAt: null,
        lapsedAt: null,
        lapseDeadlineAt: null,
        endedAt: null,
        createdAt: now(),
        updatedAt: now(),
      };
      leases.set(input.sessionRowId, record);
      return record;
    }),
    getActiveLeaseForSession: vi.fn((sessionRowId: string) => {
      const lease = leases.get(sessionRowId);
      if (!lease || ['completed', 'failed', 'revoked'].includes(lease.state)) return null;
      return lease;
    }),
    revokeRunLeases: vi.fn(async () => {}),
    listOpenQuestions: vi.fn(() => []),
  };

  let ids = 0;
  const makeCtx = (): ByocPhaseContext => {
    const latestRun = store.run(run.id)!;
    const phaseCtx: PhaseContext = {
      run: latestRun,
      ports,
      store,
      effects: runner,
      workMode: {
        conflictResolution: true,
        start: async () => { throw new Error('unused'); },
        observe: async () => { throw new Error('unused'); },
        followUp: async () => { throw new Error('unused'); },
        retry: async () => { throw new Error('unused'); },
      },
      now,
      newId: () => `id-${++ids}`,
      signal: undefined,
      visualEvidenceEnabled: false,
    };
    return {
      run: latestRun,
      github: ports.github,
      byoc,
      instructionPin: (_runId, role) => ({ digest: `digest-${role}`, builtinTools: ['get_run_context', 'ask_owner'] }),
      store,
      effects: runner,
      phaseCtx,
      remoteUrl: 'https://github.com/org/repo.git',
      author: { name: 'alice', email: '14+alice@users.noreply.github.com' },
      now,
      newId: () => `id-${++ids}`,
    };
  };

  const setPullHead = (sha: string, files: Record<string, string>) => {
    const previous = ports.state.pulls[0]!.headSha;
    ports.state.ancestry.set(sha, new Set([previous, ...(ports.state.ancestry.get(previous) ?? [])]));
    ports.state.files.set(sha, new Map(Object.entries(files)));
    ports.state.branchHeads.set(branch, sha);
    ports.state.pulls[0]!.headSha = sha;
  };

  const postReview = async (verdict: 'approve' | 'changes_requested') => {
    store.updatePiece(run.id, 'p1', { state: 'in_review', blocker: null });
    await byocPieces(makeCtx(), vi.fn());
    const reviewer = store.activeSession(run.id, 'reviewer', 'p1')!;
    const { attempt: round, headSha } = store.rounds(run.id, 'p1').at(-1)!;
    const resultSha = 'b'.repeat(40);
    setPullHead(resultSha, {
      ...Object.fromEntries(ports.state.files.get(headSha)!),
      [`docs/plans/issue-42/reviews/piece-p1-round-${round}.md`]: reviewMarkdown({ pieceId: 'p1', round, headSha, verdict }),
    });
    leases.get(reviewer.id)!.state = 'completed';
    store.updateLocalTurn(reviewer.id, { status: 'completed', resultSha });
    await byocPieces(makeCtx(), vi.fn());
    return resultSha;
  };

  return {
    db,
    store,
    effects,
    ports,
    byoc,
    leases,
    run,
    pull,
    planSha,
    makeCtx,
    setPullHead,
    postReview,
    advanceClock(ms: number) {
      clock += ms;
    },
  };
}

describe('byocPieces', () => {
  it.each(['approve', 'changes_requested'] as const)(
    'one reassessment after no change on a completed BYOC fix lease (%s)', async (verdict) => {
      const f = await makeFixture();
      const { run, store, leases, ports } = f;
      const tick = () => byocPieces(f.makeCtx(), vi.fn());
      const head = await f.postReview('changes_requested');
      await tick();
      const row = store.activeSession(run.id, 'implementer', 'p1')!;
      leases.get(row.id)!.state = 'completed';
      store.updateLocalTurn(row.id, { status: 'completed', resultSha: head });
      await tick();
      expect(store.pieces(run.id)[0]).toMatchObject({ state: 'in_review', blocker: null, roundsUsed: 1 });
      expect(store.reviewControl(run.id, 'p1')?.lastUnchangedFixAttempt).toBe(1);
      expect(f.effects.all(run.id).filter(({ kind }) => kind === 'push_branch')).toHaveLength(0);
      await tick();
      await tick();
      const next = store.activeSession(run.id, 'reviewer', 'p1')!;
      expect(leases.get(next.id)?.offer.prompt.includes('piece-p1-round-1.md')).toBe(true);
      const resultSha = ports.copilot.commit(f.pull.number, {
        'docs/plans/issue-42/reviews/piece-p1-round-2.md': reviewMarkdown({ pieceId: 'p1', round: 2, headSha: head, verdict }),
      });
      leases.get(next.id)!.state = 'completed';
      store.updateLocalTurn(next.id, { status: 'completed', resultSha });
      await tick();
      await tick();
      if (verdict === 'approve') expect(store.pieces(run.id)[0]?.state).toBe('ready');
      else expect(store.reviewControl(run.id, 'p1')?.decision).toMatchObject({ reason: 'unchanged_fix', reviewAttempt: 2 });
      expect([...leases.values()].map((lease) => lease.passKind)).toEqual(['review_piece', 'fix_piece', 'review_piece']);
    },
  );

  it.each(['partial result', 'unanswered question'] as const)(
    'refuses unchanged fix proof through the lease coordinator (%s)', async (reason) => {
      const f = await makeFixture();
      const { store, run, effects } = f;
      const { now } = f.makeCtx();
      const head = await f.postReview('changes_requested');
      const leases = createByocLeaseStore(f.db, now);
      const { byocBridge: { runPorts } } = createRunsByocBridge({
        store, effects, now, publishRunChange: vi.fn(), visibleRun: vi.fn(),
        activityIngest: { record: vi.fn(), recordMany: vi.fn(), finalize: vi.fn() },
        identity: {
          repositoryContext: vi.fn(), readGrant: vi.fn(), readTokens: vi.fn(),
          readCopilotToken: vi.fn(), copilotLaunchAccount: vi.fn(),
        },
      });
      const builtinTools = createByocBuiltinTools({ leases, now, onLeaseChanged: runPorts.onLeaseChanged });
      const byoc = createLeaseCoordinator({
        leases, now, builtinTools, runPorts, trackBackground: vi.fn(), resolveOwnerUserId: vi.fn(), getBridge: vi.fn(),
        tokenBroker: { issueToken: vi.fn(), rotateIfLent: async () => {} },
        store: {
          listActiveRunners: () => [], getRunnerById: () => undefined,
          getSettings: () => ({
            version: 1, gatewayKeyRef: null, gatewayPort: null, relayMode: 'none',
            relayUrl: null, accountSessionLimit: 1, updatedAt: now(),
          }),
        },
      });
      const tick = () => byocPieces({ ...f.makeCtx(), byoc }, vi.fn());
      await tick();
      const sessionId = store.activeSession(run.id, 'implementer', 'p1')!.id;
      const { id: leaseId, epoch } = byoc.getActiveLeaseForSession(sessionId)!;
      leases.markOffered(leaseId);
      const lease = leases.markAccepted(leaseId, epoch)!;
      const ref = { leaseId, epoch, sessionId };
      if (reason === 'unanswered question') {
        builtinTools.handleQuestionAsk(lease, { ...ref, questionId: 'q1', question: 'Continue?' });
      }
      byoc.handleSessionState(runnerId, lease, { ...ref, state: 'running', resultSha: head });
      byoc.handleSessionState(runnerId, lease, {
        ...ref, state: 'ended', ...(reason === 'unanswered question' && { resultSha: head }),
      });
      if (reason === 'unanswered question') expect(store.localTurn(sessionId)?.status).toBe('failed');
      else expect(store.localTurn(sessionId)?.resultSha).toBeNull();
      await tick();
      await tick();
      expect(store.reviewControl(run.id, 'p1')?.lastUnchangedFixAttempt ?? null).toBeNull();
      expect(store.pieces(run.id)[0]?.blocker).toBe('implementer_failed');
      expect(store.run(run.id)?.state).toBe('needs_attention');
      expect(leases.listLeasesForRun(run.id).map(({ passKind }) => passKind)).toEqual(['fix_piece']);
      expect(byoc.listOpenQuestions(run.id)).toEqual([]);
    },
  );

  it.each(['active', 'failed', 'missing', 'incomplete', 'stale', 'different', 'question'] as const)(
    'will not reassess an unverified BYOC fix (%s)', async (mode) => {
      const f = await makeFixture();
      const { run, store, leases, ports } = f;
      const tick = () => byocPieces(f.makeCtx(), vi.fn());
      const head = await f.postReview('changes_requested');
      await tick();
      const row = store.activeSession(run.id, 'implementer', 'p1')!;
      const status = mode === 'failed' ? 'failed' : 'completed';
      leases.get(row.id)!.state = mode === 'active' ? 'waiting_owner' : status;
      const resultSha = mode === 'different' ? ports.copilot.commit(f.pull.number, {}) : mode === 'missing' ? null : head;
      store.updateLocalTurn(row.id, { status, resultSha });
      if (mode === 'stale') ports.copilot.commit(f.pull.number, { 'src/late.ts': 'changed' });
      if (mode === 'question') vi.mocked(f.byoc.listOpenQuestions).mockReturnValue([{
        id: 'question', runId: run.id, leaseId: leases.get(row.id)!.id, sessionRowId: row.id, question: 'Continue?',
        choices: [], state: 'open', answer: null, delivered: false, createdAt: 1234, answeredAt: null,
      }]);
      if (mode === 'incomplete') vi.spyOn(ports.github, 'compare').mockResolvedValue({ files: [], complete: false });
      await tick();
      await tick();
      if (mode === 'active' || mode === 'question') expect(store.activeSession(run.id, 'implementer', 'p1')?.id).toBe(row.id);
      else expect(store.run(run.id)?.state).toBe('needs_attention');
      expect(store.reviewControl(run.id, 'p1')?.lastUnchangedFixAttempt ?? null).toBeNull();
      expect(leases.size).toBe(2);
    },
  );

  it('restores the original BYOC comparison on recheck before closing unused automatic slots', async () => {
    const f = await makeFixture();
    const { run, store, ports } = f;
    const tick = () => byocPieces(f.makeCtx(), vi.fn());
    const head = await f.postReview('changes_requested');
    await tick();
    const fix = store.activeSession(run.id, 'implementer', 'p1')!;
    f.leases.get(fix.id)!.state = 'completed';
    store.updateLocalTurn(fix.id, { status: 'completed', resultSha: head });
    vi.spyOn(ports.github, 'compare').mockResolvedValueOnce({ complete: false, files: [] });
    await tick();
    const hold = store.scopeHold(run.id)!;
    expect(hold).toMatchObject({ attempt: 1, pass: 'fix_piece', startSha: head });
    await recheckScope(f.makeCtx().phaseCtx, hold);
    expect(store.reviewControl(run.id, 'p1')).toMatchObject({ lastUnchangedFixAttempt: 1, automaticClosed: true });
    await tick();
    expect(store.rounds(run.id, 'p1').at(-1)).toMatchObject({ attempt: 2, headSha: head });
  });

  it('does not post a BYOC verdict or move the trusted head after Stop during verification', async () => {
    const f = await makeFixture();
    const read = f.ports.github.fileAt;
    f.ports.github.fileAt = async (...args) => {
      f.store.transition(f.run.id, ['working'], 'stopping');
      return read(...args);
    };
    await f.postReview('approve');
    expect(f.store.run(f.run.id)).toMatchObject({ state: 'stopping', pull: { headSha: f.planSha } });
    expect(f.store.rounds(f.run.id, 'p1')[0]?.state).not.toBe('posted');
  });

  it.each(['protected', 'incomplete', 'retargeted'] as const)('withholds the final handoff (%s)', async (mode) => {
    const f = await makeFixture();
    f.store.updatePiece(f.run.id, 'p1', { state: 'ready', openFindings: 0 });
    const onAllReady = vi.fn(async () => {});
    if (mode === 'retargeted') f.ports.state.pulls[0]!.baseRef = 'other';
    else f.setPullHead('f'.repeat(40), { 'README.md': '# repo', 'docs/plans/issue-42/plan.md': 'late edit' });
    if (mode === 'incomplete') vi.spyOn(f.ports.github, 'compare').mockResolvedValueOnce({ complete: false, files: [] });
    await byocPieces(f.makeCtx(), onAllReady);
    expect(f.store.run(f.run.id)).toMatchObject({
      state: 'needs_attention', attentionCode: mode === 'protected' ? 'PHASE_SCOPE_INVALID' : 'PHASE_DIFF_INCOMPLETE',
    });
    expect(f.store.scopeHold(f.run.id)?.startSha).toBe(f.planSha);
    expect(onAllReady).not.toHaveBeenCalled();
    expect(f.leases.size).toBe(0);
  });

  it('drives implement_piece -> review_piece (changes_requested) -> fix_piece -> review_piece (approve) -> onAllPiecesReady', async () => {
    const { store, byoc, leases, run, makeCtx, setPullHead, planSha } = await makeFixture();
    const onAllReady = vi.fn(async (_ctx: ByocPhaseContext, _pull: PullInfo) => {});

    // 1. Enqueue implement_piece
    await byocPieces(makeCtx(), onAllReady);
    expect(vi.mocked(byoc.enqueueLease).mock.calls[0]![0]).toMatchObject({
      role: 'implementer',
      passKind: 'implement_piece',
      offer: expect.objectContaining({ headMustExist: true, pushBranch: true, loadoutDigest: 'digest-implementer' }),
    });
    const implSession = store.activeSession(run.id, 'implementer', 'p1')!;
    expect(store.reviewControl(run.id, 'p1')?.pieceStartSha).toBe(planSha);

    // 2. Implementer pushes src/cursor.ts
    const sha1 = '1'.repeat(40);
    setPullHead(sha1, {
      'README.md': '# repo',
      'docs/plans/issue-42/plan.md': '# plan',
      'src/cursor.ts': 'export const encode = () => "a";',
    });
    leases.get(implSession.id)!.state = 'completed';
    store.updateLocalTurn(implSession.id, { status: 'completed', resultSha: sha1 });
    await byocPieces(makeCtx(), onAllReady);
    expect(store.pieces(run.id)[0]!.state).toBe('in_review');

    // 3. Enqueue review_piece with allowedWritePrefixes
    await byocPieces(makeCtx(), onAllReady);
    const reviewPrompt = vi.mocked(byoc.enqueueLease).mock.calls[1]![0].offer.prompt;
    expect(reviewPrompt.includes('no shell') && reviewPrompt.includes('missing evidence')).toBe(true);
    expect(/submit_review|ask_requester|report_progress/.test(reviewPrompt)).toBe(false);
    expect(vi.mocked(byoc.enqueueLease).mock.calls[1]![0]).toMatchObject({
      role: 'reviewer',
      passKind: 'review_piece',
      offer: expect.objectContaining({
        allowedWritePrefixes: ['docs/plans/issue-42/'],
        loadoutDigest: 'digest-reviewer',
      }),
    });
    const rev1Session = store.activeSession(run.id, 'reviewer', 'p1')!;

    // 4. Reviewer writes round 1 changes_requested
    const sha2 = '2'.repeat(40);
    setPullHead(sha2, {
      'README.md': '# repo',
      'docs/plans/issue-42/plan.md': '# plan',
      'src/cursor.ts': 'export const encode = () => "a";',
      'docs/plans/issue-42/reviews/piece-p1-round-1.md': reviewMarkdown({
        pieceId: 'p1',
        round: 1,
        headSha: sha1,
        verdict: 'changes_requested',
      }),
    });
    leases.get(rev1Session.id)!.state = 'completed';
    store.updateLocalTurn(rev1Session.id, { status: 'completed', resultSha: sha2 });
    await byocPieces(makeCtx(), onAllReady);
    expect(store.rounds(run.id, 'p1')[0]!.state).toBe('posted');
    const { github, run: reviewed } = makeCtx();
    const evidence = await readReviewEvidence(github, reviewed, store.pieces(run.id)[0]!, store.rounds(run.id, 'p1')[0]!,
      store.reviewControl(run.id, 'p1')!.pieceStartSha);
    expect(evidence).toMatchObject({
      kind: 'current', reviewedSha: sha1, headSha: sha2, verdict: { verdict: 'changes_requested' }, feedback: [],
    });
    expect(leases.size).toBe(2);

    // 5. Act on verdict -> enqueue fix_piece
    store.updatePiece(run.id, 'p1', { retryGuidance: 'Check the cursor boundary.' });
    await byocPieces(makeCtx(), onAllReady);
    expect(vi.mocked(byoc.enqueueLease).mock.calls[2]![0]).toMatchObject({
      role: 'implementer',
      passKind: 'fix_piece',
    });
    expect(store.pieces(run.id)[0]!.state).toBe('revising');
    const fixPrompt = vi.mocked(byoc.enqueueLease).mock.calls[2]![0].offer.prompt;
    expect(fixPrompt.includes('<untrusted-data source="requester-guidance">\nCheck the cursor boundary.')).toBe(true);
    expect(fixPrompt.includes('piece-p1-round-1.md') && fixPrompt.includes('criteriaChecks[].evidence')).toBe(true);
    expect(fixPrompt.includes('check-scope.mjs') || fixPrompt.includes('--allow-empty-fix')).toBe(false);
    expect(store.pieces(run.id)[0]!.retryGuidance).toBeNull();
    const fixSession = store.activeSession(run.id, 'implementer', 'p1')!;

    // 6. Fixer pushes fix
    const sha3 = '3'.repeat(40);
    setPullHead(sha3, {
      'README.md': '# repo',
      'docs/plans/issue-42/plan.md': '# plan',
      'src/cursor.ts': 'export const encode = () => "fixed";',
      'docs/plans/issue-42/reviews/piece-p1-round-1.md': reviewMarkdown({
        pieceId: 'p1',
        round: 1,
        headSha: sha1,
        verdict: 'changes_requested',
      }),
    });
    leases.get(fixSession.id)!.state = 'completed';
    store.updateLocalTurn(fixSession.id, { status: 'completed', resultSha: sha3 });
    await byocPieces(makeCtx(), onAllReady);
    expect(store.pieces(run.id)[0]!.state).toBe('in_review');

    // 7. Enqueue round 2 review_piece
    await byocPieces(makeCtx(), onAllReady);
    const rev2Session = store.activeSession(run.id, 'reviewer', 'p1')!;
    const sha4 = '4'.repeat(40);
    setPullHead(sha4, {
      'README.md': '# repo',
      'docs/plans/issue-42/plan.md': '# plan',
      'src/cursor.ts': 'export const encode = () => "fixed";',
      'docs/plans/issue-42/reviews/piece-p1-round-1.md': reviewMarkdown({
        pieceId: 'p1',
        round: 1,
        headSha: sha1,
        verdict: 'changes_requested',
      }),
      'docs/plans/issue-42/reviews/piece-p1-round-2.md': reviewMarkdown({
        pieceId: 'p1',
        round: 2,
        headSha: sha3,
        verdict: 'approve',
      }),
    });
    leases.get(rev2Session.id)!.state = 'completed';
    store.updateLocalTurn(rev2Session.id, { status: 'completed', resultSha: sha4 });
    await byocPieces(makeCtx(), onAllReady);
    expect(store.rounds(run.id, 'p1')[1]!.state).toBe('posted');

    // 8. Act on approval -> piece ready
    await byocPieces(makeCtx(), onAllReady);
    expect(store.pieces(run.id)[0]!.state).toBe('ready');

    // 9. Next tick invokes onAllReady (conflict stage)
    await byocPieces(makeCtx(), onAllReady);
    expect(onAllReady).toHaveBeenCalledTimes(1);
  });

  it('blocks implementer when pushed diff touches .github/workflows', async () => {
    const { store, leases, run, makeCtx, setPullHead } = await makeFixture();
    await byocPieces(makeCtx(), vi.fn(async () => {}));
    const impl = store.activeSession(run.id, 'implementer', 'p1')!;

    const badSha = '9'.repeat(40);
    setPullHead(badSha, {
      'README.md': '# repo',
      'docs/plans/issue-42/plan.md': '# plan',
      '.github/workflows/ci.yml': 'name: hacked',
    });
    leases.get(impl.id)!.state = 'completed';
    store.updateLocalTurn(impl.id, { status: 'completed', resultSha: badSha });

    await byocPieces(makeCtx(), vi.fn(async () => {}));
    expect(store.pieces(run.id)[0]!.state).not.toBe('in_review');
    expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PHASE_SCOPE_INVALID' });
    expect(store.scopeHold(run.id)?.paths).toEqual(['.github/workflows/ci.yml']);
  });

  it('does not accept a stale result SHA as the observed PR head', async () => {
    const f = await makeFixture();
    const tick = () => byocPieces(f.makeCtx(), vi.fn());
    await tick();
    const impl = f.store.activeSession(f.run.id, 'implementer', 'p1')!;
    const sha = '2'.repeat(40);
    f.setPullHead(sha, { 'README.md': '# repo', 'docs/plans/issue-42/plan.md': '# plan', 'src/test.ts': 'new' });
    f.leases.get(impl.id)!.state = 'completed';
    f.store.updateLocalTurn(impl.id, { status: 'completed', resultSha: sha });
    f.ports.state.pulls[0]!.headSha = '3'.repeat(40);
    await tick();
    expect(f.store.run(f.run.id)).toMatchObject({ attentionCode: 'PHASE_DIFF_INCOMPLETE', pull: { headSha: f.planSha } });
    expect(f.store.scopeHold(f.run.id)?.startSha).toBe(f.planSha);
  });

  it('does not treat an empty initial tree, a diverted branch, or a replaced history as a completed implementation', async () => {
    for (const mode of ['empty', 'substituted', 'diverged']) {
      const f = await makeFixture();
      const tick = () => byocPieces(f.makeCtx(), vi.fn());
      await tick();
      const row = f.store.activeSession(f.run.id, 'implementer', 'p1')!;
      const sha = '2'.repeat(40);
      f.setPullHead(sha, {
        'README.md': '# repo', 'docs/plans/issue-42/plan.md': '# plan',
        ...(mode !== 'empty' && { 'src/caller.ts': 'outside' }),
      });
      if (mode === 'diverged') f.ports.state.ancestry.delete(sha);
      if (mode === 'substituted') f.ports.state.pulls[0]!.headRepoId = 'unrelated';
      f.leases.get(row.id)!.state = 'completed';
      f.store.updateLocalTurn(row.id, { status: 'completed', resultSha: sha });
      await tick();
      expect(f.store.run(f.run.id)?.state).toBe('needs_attention');
      expect(f.store.pieces(f.run.id)[0]?.state).not.toBe('in_review');
      expect(f.store.activeSession(f.run.id, 'implementer', 'p1')).toBeUndefined();
    }
  });

  it.each(['failed', 'completed'] as const)('does not rebase a review retry on a %s turn with an unreported push', async (status) => {
    const f = await makeFixture();
    const tick = () => byocPieces(f.makeCtx(), vi.fn());
    f.store.updatePiece(f.run.id, 'p1', { state: 'in_review' });
    await tick();
    const row = f.store.activeSession(f.run.id, 'reviewer', 'p1')!;
    f.setPullHead('2'.repeat(40), { 'README.md': '# repo', 'docs/plans/issue-42/plan.md': '# plan', 'src/a.ts': 'unexpected' });
    f.leases.get(row.id)!.state = status;
    f.store.updateLocalTurn(row.id, { status, resultSha: null });
    await tick();
    expect(f.store.scopeHold(f.run.id)).toMatchObject({ pass: 'review_piece', startSha: f.planSha, attempt: 1 });
    expect(f.store.rounds(f.run.id, 'p1')[0]).toMatchObject({ counted: false, state: 'discarded' });
    expect(f.store.pieces(f.run.id)[0]?.roundsUsed).toBe(0);
    await tick();
    expect(f.byoc.enqueueLease).toHaveBeenCalledTimes(1);
  });

  it('validates the exact review-only successor after reading its document, not the earlier pull snapshot', async () => {
    const f = await makeFixture();
    const tick = () => byocPieces(f.makeCtx(), vi.fn());
    f.store.updatePiece(f.run.id, 'p1', { state: 'in_review' });
    await tick();
    const row = f.store.activeSession(f.run.id, 'reviewer', 'p1')!;
    const sha = '3'.repeat(40);
    f.setPullHead(sha, {
      'README.md': '# repo', 'docs/plans/issue-42/plan.md': '# plan',
      'docs/plans/issue-42/reviews/piece-p1-round-1.md': reviewMarkdown({
        pieceId: 'p1', round: 1, headSha: f.planSha, verdict: 'approve',
      }),
    });
    f.leases.get(row.id)!.state = 'completed';
    f.store.updateLocalTurn(row.id, { status: 'completed', resultSha: sha });
    const read = f.ports.github.fileAt;
    vi.spyOn(f.ports.github, 'fileAt').mockImplementationOnce(async (path, ref) => {
      f.ports.state.pulls[0]!.headSha = '4'.repeat(40);
      return read(path, ref);
    });
    await tick();
    expect(f.store.run(f.run.id)?.attentionCode).toBe('PHASE_DIFF_INCOMPLETE');
    expect(f.store.rounds(f.run.id, 'p1')[0]?.verdict).toBeNull();
  });

  it('rejects a reviewer push that modifies source code outside docs/plans/issue-42/', async () => {
    const { store, leases, run, makeCtx, setPullHead } = await makeFixture();
    store.updatePiece(run.id, 'p1', { state: 'in_review' });
    await byocPieces(makeCtx(), vi.fn(async () => {}));
    const rev = store.activeSession(run.id, 'reviewer', 'p1')!;

    const badSha = '8'.repeat(40);
    setPullHead(badSha, {
      'README.md': '# repo',
      'docs/plans/issue-42/plan.md': '# plan',
      'docs/plans/issue-42/reviews/piece-p1-round-1.md': reviewMarkdown({
        pieceId: 'p1',
        round: 1,
        headSha: 'a'.repeat(40),
        verdict: 'approve',
      }),
      'src/secret.ts': 'sneaky',
    });
    leases.get(rev.id)!.state = 'completed';
    store.updateLocalTurn(rev.id, { status: 'completed', resultSha: badSha });

    await byocPieces(makeCtx(), vi.fn(async () => {}));
    expect(store.run(run.id)?.attentionCode).toBe('PHASE_SCOPE_INVALID');
    expect(store.rounds(run.id, 'p1')[0]).toMatchObject({ state: 'discarded', counted: false });
  });

  it('holds protected edits separately from failed turns, pending checks and stale verdicts', async () => {
    // 1. Implementer interrupted & failed & no changes & plan modified note
    const f1 = await makeFixture();
    await byocPieces(f1.makeCtx(), vi.fn(async () => {}));
    const impl1 = f1.store.activeSession(f1.run.id, 'implementer', 'p1')!;
    // Active lease waits
    await byocPieces(f1.makeCtx(), vi.fn(async () => {}));
    expect(f1.store.pieces(f1.run.id)[0]!.state).toBe('implementing');
    // Interrupted
    f1.leases.delete(impl1.id);
    await byocPieces(f1.makeCtx(), vi.fn(async () => {}));
    expect(f1.store.pieces(f1.run.id)[0]!.blocker).toBe('implementer_failed');
    expect(f1.store.run(f1.run.id)!.attentionCode).toBe('PIECES_BLOCKED');

    // Clear blocker & retry -> no changes
    f1.store.updatePiece(f1.run.id, 'p1', { state: 'pending', blocker: null });
    await byocPieces(f1.makeCtx(), vi.fn(async () => {}));
    expect(f1.store.run(f1.run.id)!.state).toBe('working');
    const impl2 = f1.store.activeSession(f1.run.id, 'implementer', 'p1')!;
    f1.leases.get(impl2.id)!.state = 'completed';
    f1.store.updateLocalTurn(impl2.id, { status: 'completed', resultSha: null });
    await byocPieces(f1.makeCtx(), vi.fn(async () => {}));
    expect(f1.store.pieces(f1.run.id)[0]!.blocker).toBe('implementer_failed');

    // Clear blocker & retry -> failed turn
    f1.store.updatePiece(f1.run.id, 'p1', { state: 'pending', blocker: null });
    await byocPieces(f1.makeCtx(), vi.fn(async () => {}));
    const impl3 = f1.store.activeSession(f1.run.id, 'implementer', 'p1')!;
    f1.leases.get(impl3.id)!.state = 'failed';
    f1.store.updateLocalTurn(impl3.id, { status: 'failed', errorNote: 'Build failed' });
    await byocPieces(f1.makeCtx(), vi.fn(async () => {}));
    expect(f1.store.pieces(f1.run.id)[0]!.blocker).toBe('implementer_failed');

    // A successful implementer turn that edits the plan is held until the branch is corrected.
    f1.store.updatePiece(f1.run.id, 'p1', { state: 'pending', blocker: null });
    await byocPieces(f1.makeCtx(), vi.fn(async () => {}));
    const impl4 = f1.store.activeSession(f1.run.id, 'implementer', 'p1')!;
    const shaPlan = '5'.repeat(40);
    f1.setPullHead(shaPlan, {
      'README.md': '# repo',
      'docs/plans/issue-42/plan.md': '# edited plan',
      'src/cursor.ts': 'export const ok = 1;',
    });
    f1.leases.get(impl4.id)!.state = 'completed';
    f1.store.updateLocalTurn(impl4.id, { status: 'completed', resultSha: shaPlan });
    await byocPieces(f1.makeCtx(), vi.fn(async () => {}));
    expect(f1.store.run(f1.run.id)?.attentionCode).toBe('PHASE_SCOPE_INVALID');
    const corrected = 'b'.repeat(40);
    f1.setPullHead(corrected, {
      'README.md': '# repo',
      'docs/plans/issue-42/plan.md': '# plan',
      'src/cursor.ts': 'export const ok = 1;',
    });
    await recheckScope(f1.makeCtx().phaseCtx, f1.store.scopeHold(f1.run.id)!);
    expect(f1.store.pieces(f1.run.id)[0]!.state).toBe('in_review');

    // 2. Reviewer modifies another file inside docs/plans/issue-42/.
    await byocPieces(f1.makeCtx(), vi.fn(async () => {}));
    const rev1 = f1.store.activeSession(f1.run.id, 'reviewer', 'p1')!;
    const shaRevOther = '6'.repeat(40);
    f1.setPullHead(shaRevOther, {
      'README.md': '# repo',
      'docs/plans/issue-42/plan.md': '# reviewer touched plan too!',
      'src/cursor.ts': 'export const ok = 1;',
      'docs/plans/issue-42/reviews/piece-p1-round-1.md': reviewMarkdown({
        pieceId: 'p1', round: 1, headSha: corrected, verdict: 'approve',
      }),
    });
    f1.leases.get(rev1.id)!.state = 'completed';
    f1.store.updateLocalTurn(rev1.id, { status: 'completed', resultSha: shaRevOther });
    await byocPieces(f1.makeCtx(), vi.fn(async () => {}));
    expect(f1.store.rounds(f1.run.id, 'p1')[0]!.state).toBe('discarded');
    expect(f1.store.pieces(f1.run.id)[0]!.roundsUsed).toBe(0);
    expect(f1.store.run(f1.run.id)?.attentionCode).toBe('PHASE_SCOPE_INVALID');

    // 3. Reviewer interrupted, failed, missing review file, and invalid verdict
    const f2 = await makeFixture();
    f2.store.updatePiece(f2.run.id, 'p1', { state: 'in_review' });
    await byocPieces(f2.makeCtx(), vi.fn(async () => {}));
    const rInt = f2.store.activeSession(f2.run.id, 'reviewer', 'p1')!;
    f2.leases.delete(rInt.id);
    await byocPieces(f2.makeCtx(), vi.fn(async () => {}));
    expect(f2.store.pieces(f2.run.id)[0]!.blocker).toBe('reviewer_failed');

    f2.store.updatePiece(f2.run.id, 'p1', { blocker: null });
    await byocPieces(f2.makeCtx(), vi.fn(async () => {}));
    const rMiss = f2.store.activeSession(f2.run.id, 'reviewer', 'p1')!;
    f2.leases.get(rMiss.id)!.state = 'completed';
    f2.store.updateLocalTurn(rMiss.id, { status: 'completed', resultSha: null });
    await byocPieces(f2.makeCtx(), vi.fn(async () => {}));
    expect(f2.store.pieces(f2.run.id)[0]!.blocker).toBe('reviewer_failed');

    f2.store.updatePiece(f2.run.id, 'p1', { blocker: null });
    await byocPieces(f2.makeCtx(), vi.fn(async () => {}));
    const rBad = f2.store.activeSession(f2.run.id, 'reviewer', 'p1')!;
    const shaBadRev = '7'.repeat(40);
    f2.setPullHead(shaBadRev, {
      'README.md': '# repo',
      'docs/plans/issue-42/plan.md': '# plan',
      'docs/plans/issue-42/reviews/piece-p1-round-3.md': '# no verdict block',
    });
    f2.leases.get(rBad.id)!.state = 'completed';
    f2.store.updateLocalTurn(rBad.id, { status: 'completed', resultSha: shaBadRev });
    await byocPieces(f2.makeCtx(), vi.fn(async () => {}));
    expect(f2.store.pieces(f2.run.id)[0]!.blocker).toBe('reviewer_failed');

    // 4. actOnVerdict: pending checks -> wait_for_checks, then PR head drift -> discardRound
    const f3 = await makeFixture();
    const head = await f3.postReview('approve');
    f3.ports.state.checkRuns.set(head, [{ name: 'ci', status: 'in_progress', conclusion: null, url: null }]);
    await byocPieces(f3.makeCtx(), vi.fn(async () => {}));
    expect(f3.store.pieces(f3.run.id)[0]!.checksWaitStartedAt).not.toBeNull();

    // Head moved externally -> discardRound
    f3.setPullHead('e'.repeat(40), { ...Object.fromEntries(f3.ports.state.files.get(head)!), 'README.md': '# external push' });
    await byocPieces(f3.makeCtx(), vi.fn(async () => {}));
    expect(f3.store.rounds(f3.run.id, 'p1')[0]!.state).toBe('discarded');

    // 5. Incompatible approved plan -> PLAN_INCOMPATIBLE
    const f4 = await makeFixture();
    f4.db.prepare('UPDATE run_plan_revisions SET plan_json = ? WHERE run_id = ?').run(
      JSON.stringify({ summary: 'bad', pieces: [] }),
      f4.run.id,
    );
    await byocPieces(f4.makeCtx(), vi.fn(async () => {}));
    expect(f4.store.run(f4.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PLAN_INCOMPATIBLE' });
  });

  it.each(['checks only', 'structured', 'owner cycle', 'unchanged fix'] as const)(
    'holds a posted BYOC review instead of leasing or entering conflict handling (%s)', async (mode) => {
      const f = await makeFixture();
      const id = f.run.id;
      const ownerCycles = mode === 'owner cycle' ? 2 : 0;
      const unchanged = mode === 'unchanged fix';
      const roundsUsed = ownerCycles || unchanged ? 1 : 2;
      f.store.updatePiece(id, 'p1', { roundsUsed });
      const head = await f.postReview(mode === 'checks only' ? 'approve' : 'changes_requested');
      if (ownerCycles || unchanged) f.store.saveReviewControl(id, 'p1', null, {
        version: 4, pieceStartSha: f.planSha, ownerCycles, automaticClosed: ownerCycles > 0,
        lastUnchangedFixAttempt: unchanged ? 1 : null, decision: null,
      });
      if (mode === 'checks only') f.ports.state.statuses.set(head, [{ context: 'ci', state: 'error', url: null }]);
      const allReady = vi.fn();
      const tick = () => byocPieces(f.makeCtx(), allReady);
      await tick();
      const control = f.store.reviewControl(id, 'p1');
      expect(f.store.run(id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PIECE_DECISION_REQUIRED' });
      expect(f.store.pieces(id)[0]).toMatchObject({ state: 'in_review', roundsUsed, openFindings: 1, blocker: null });
      expect(f.store.rounds(id, 'p1')[0]).toMatchObject({ state: 'posted', counted: false });
      expect(control).toMatchObject({
        automaticClosed: true, ownerCycles, decision: {
          reviewAttempt: 1, reviewedSha: f.planSha, branchHeadSha: head, nativeReview: null, disposition: 'pending',
          failingChecks: mode === 'checks only' ? [{ name: 'ci', outcome: 'error', url: null }] : [],
        },
      });
      await tick();
      await tick();
      expect(f.store.reviewControl(id, 'p1')).toEqual(control);
      expect(f.leases.size).toBe(1);
      expect(allReady).not.toHaveBeenCalled();
    },
  );

  it('keeps a BYOC fix scoped to the current actionable failures, not proven baseline failures', async () => {
    const f = await makeFixture();
    const head = await f.postReview('approve');
    f.store.saveReviewControl(f.run.id, 'p1', null, {
      version: 1, pieceStartSha: f.planSha, automaticClosed: false, ownerCycles: 0, lastUnchangedFixAttempt: null, decision: null,
    });
    const identity = {
      name: 'legacy-format', path: 'README.md', appId: 2, sourceRule: 'missing_final_newline' as const,
      diagnosticDigest: 'd'.repeat(64), location: { startLine: 1, endLine: 1, startColumn: null, endColumn: null },
    };
    f.ports.state.failureEvidence.set(f.planSha, [{ ...identity, checkRunId: 50 }]);
    f.ports.state.failureEvidence.set(head, [{ ...identity, checkRunId: 51 }]);
    f.ports.state.checkRuns.set(head, [{ name: 'legacy-format', id: 51, appId: 2, status: 'completed', conclusion: 'failure', url: null }]);
    f.ports.state.statuses.set(head, [{ context: 'test-cursor', state: 'error', url: null }]);
    await byocPieces(f.makeCtx(), vi.fn());
    expect(f.store.pieces(f.run.id)[0]).toMatchObject({ state: 'revising', roundsUsed: 1, checksTotal: 2 });
    const prompt = vi.mocked(f.byoc.enqueueLease).mock.calls.at(-1)![0].offer.prompt;
    expect(prompt.includes('test-cursor')).toBe(true);
    expect(prompt.includes('legacy-format')).toBe(false);
  });

  it('does not issue a BYOC fix lease if the checked head moves during base resolution', async () => {
    const f = await makeFixture();
    const head = await f.postReview('changes_requested');
    delete f.ports.state.pulls[0]!.baseSha;
    const branch = f.ports.github.branch;
    vi.spyOn(f.ports.github, 'branch').mockImplementationOnce((ref) => {
      f.setPullHead('c'.repeat(40), { ...Object.fromEntries(f.ports.state.files.get(head)!), 'src/changed.ts': 'late' });
      return branch(ref);
    });
    await byocPieces(f.makeCtx(), vi.fn());
    expect(f.leases.size).toBe(1);
    expect(f.store.pieces(f.run.id)[0]).toMatchObject({ state: 'in_review', roundsUsed: 0 });
    expect(f.store.reviewControl(f.run.id, 'p1')).toBeNull();
  });

  it.each(['reconnected', 'issue gone', 'stopped'] as const)(
    'does not resume a pending decision during BYOC reauthorization (%s)', async (mode) => {
      const f = await makeFixture();
      const { id } = f.run;
      await f.postReview('changes_requested');
      f.store.updatePiece(id, 'p1', { roundsUsed: 2 });
      await byocPieces(f.makeCtx(), vi.fn());
      const control = f.store.reviewControl(id, 'p1');
      expect(control?.decision?.disposition).toBe('pending');
      const openRepository = vi.fn(async () => f.ports.github);
      const byocPhase = vi.fn(async () => {});
      const engine = createRunEngine({
        store: f.store, effects: f.effects, now: f.makeCtx().now,
        access: { open: async () => f.ports, openRepository },
        byoc: { byoc: f.byoc, instructionPin: f.makeCtx().instructionPin },
        byocPhases: { byocPieces: byocPhase },
      });
      f.store.block(id, 'needs_auth', 'REAUTH_REQUIRED');
      f.ports.fault('github.issue', 'reauth');
      await engine.refreshRun(id);
      expect(f.store.run(id)?.state).toBe('needs_auth');
      if (mode === 'reconnected') {
        openRepository.mockRejectedValueOnce(new RunAccessLost('GENERATION_ADVANCED', 2));
      } else if (mode === 'issue gone') {
        f.ports.state.issues.length = 0;
      } else {
        vi.spyOn(f.ports.github, 'issue').mockImplementationOnce(async () => {
          f.store.transition(id, ['needs_auth'], 'stopping');
          throw new RunAccessLost('REAUTH_REQUIRED');
        });
      }
      await engine.refreshRun(id);
      expect(byocPhase).not.toHaveBeenCalled();
      expect(f.leases.size).toBe(1);
      expect(f.store.reviewControl(id, 'p1')).toEqual(control);
      if (mode === 'reconnected') {
        expect(f.store.run(id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PIECE_DECISION_REQUIRED', connectionGeneration: 2 });
      } else {
        expect(f.store.run(id)?.state).toBe(mode === 'issue gone' ? 'failed' : 'stopped');
        expect(f.byoc.revokeRunLeases).toHaveBeenCalledTimes(1);
      }
    },
  );

  it('handles legacy v1 plans, failing-check normalization, exhausted review rounds, and missing sessions/base branches', async () => {
    // 6. Legacy v1 plan, multi-piece progress, missing base branch, failing checks normalization, and exhausted review rounds
    const f5 = await makeFixture();
    f5.db.prepare('UPDATE run_plan_revisions SET plan_json = ? WHERE run_id = ?').run(
      JSON.stringify({
        summary: 'Legacy v1 summary',
        pieces: [
          { id: 'p1', title: 'Cursor encoding', scope: 'Encode cursor', acceptanceChecks: ['Works'], dependsOn: [] },
        ],
      }),
      f5.run.id,
    );
    // Missing baseSha on pull + missing branch on GitHub -> blocks implementer
    delete f5.ports.state.pulls[0]!.baseSha;
    f5.ports.state.branchHeads.delete('main');
    await byocPieces(f5.makeCtx(), vi.fn(async () => {}));
    expect(f5.store.pieces(f5.run.id)[0]!.blocker).toBe('implementer_failed');

    // Restore base branch -> implement_piece launches on legacy v1 plan
    f5.ports.state.branchHeads.set('main', fakeBaseMainSha);
    f5.store.updatePiece(f5.run.id, 'p1', { state: 'pending', blocker: null });
    await byocPieces(f5.makeCtx(), vi.fn(async () => {}));
    expect(f5.store.pieces(f5.run.id)[0]!.state).toBe('implementing');

    // A named failing check with an oversized URL triggers fix_piece without the unsafe link.
    const f6 = await makeFixture();
    const head = await f6.postReview('approve');
    f6.ports.state.checkRuns.set(head, [
      { name: '  build  ', status: 'completed', conclusion: 'failure', url: `https://example.com/${'a'.repeat(2_100)}` },
      { name: 'x'.repeat(300), status: 'completed', conclusion: 'failure', url: 'https://example.com/ci' },
    ]);
    await byocPieces(f6.makeCtx(), vi.fn(async () => {}));
    expect(f6.store.pieces(f6.run.id)[0]!.state).toBe('revising');
    const prompt = vi.mocked(f6.byoc.enqueueLease).mock.calls.at(-1)![0].offer.prompt;
    expect(prompt.includes('"name": "build"')).toBe(true);
    expect(prompt.includes('a'.repeat(2_100))).toBe(false);

    // Revising implementer interrupted marks revising round failed
    const fix6 = f6.store.activeSession(f6.run.id, 'implementer', 'p1')!;
    f6.leases.delete(fix6.id);
    await byocPieces(f6.makeCtx(), vi.fn(async () => {}));
    expect(f6.store.rounds(f6.run.id, 'p1')[0]!.state).toBe('failed');

    // Reviewer modifying another file at the automatic limit cannot ready the piece.
    const f7 = await makeFixture();
    f7.store.updatePiece(f7.run.id, 'p1', { state: 'in_review', roundsUsed: 2 });
    await byocPieces(f7.makeCtx(), vi.fn(async () => {}));
    const r7 = f7.store.activeSession(f7.run.id, 'reviewer', 'p1')!;
    // Active reviewer lease waits
    await byocPieces(f7.makeCtx(), vi.fn(async () => {}));
    const sha7 = 'c'.repeat(40);
    f7.setPullHead(sha7, {
      'README.md': '# repo',
      'docs/plans/issue-42/plan.md': '# changed by reviewer',
      'docs/plans/issue-42/reviews/piece-p1-round-1.md': reviewMarkdown({
        pieceId: 'p1', round: 1, headSha: f7.planSha, verdict: 'approve',
      }),
    });
    f7.leases.get(r7.id)!.state = 'completed';
    f7.store.updateLocalTurn(r7.id, { status: 'completed', resultSha: sha7 });
    await byocPieces(f7.makeCtx(), vi.fn(async () => {}));
    expect(f7.store.pieces(f7.run.id)[0]).toMatchObject({ state: 'in_review', roundsUsed: 2 });
    expect(f7.store.run(f7.run.id)?.attentionCode).toBe('PHASE_SCOPE_INVALID');

    // Parked run with all pieces ready unparks and invokes onAllReady
    const parked = await makeFixture();
    parked.store.updatePiece(parked.run.id, 'p1', { state: 'ready' });
    parked.store.transition(parked.run.id, ['working'], 'needs_attention', { attentionCode: 'PIECES_BLOCKED', attentionNote: null });
    const onAll = vi.fn(async () => {});
    await byocPieces(parked.makeCtx(), onAll);
    expect(onAll).toHaveBeenCalledTimes(1);
    expect(parked.store.run(parked.run.id)!.state).toBe('working');

    // Reviewer failed turn & missing review file in diff
    const f8 = await makeFixture();
    f8.store.updatePiece(f8.run.id, 'p1', { state: 'in_review' });
    await byocPieces(f8.makeCtx(), vi.fn(async () => {}));
    const r8a = f8.store.activeSession(f8.run.id, 'reviewer', 'p1')!;
    f8.leases.get(r8a.id)!.state = 'failed';
    f8.store.updateLocalTurn(r8a.id, { status: 'failed', errorNote: 'Reviewer error' });
    await byocPieces(f8.makeCtx(), vi.fn(async () => {}));
    expect(f8.store.pieces(f8.run.id)[0]!.blocker).toBe('reviewer_failed');

    f8.store.updatePiece(f8.run.id, 'p1', { blocker: null });
    await byocPieces(f8.makeCtx(), vi.fn(async () => {}));
    const r8b = f8.store.activeSession(f8.run.id, 'reviewer', 'p1')!;
    const sha8b = 'd'.repeat(40);
    f8.setPullHead(sha8b, {
      'README.md': '# repo',
      'docs/plans/issue-42/plan.md': '# wrong file, no review file',
    });
    f8.leases.get(r8b.id)!.state = 'completed';
    f8.store.updateLocalTurn(r8b.id, { status: 'completed', resultSha: sha8b });
    await byocPieces(f8.makeCtx(), vi.fn(async () => {}));
    expect(f8.store.run(f8.run.id)?.attentionCode).toBe('PHASE_SCOPE_INVALID');

    // Missing session/turn guards for followImplementer and followReviewer
    const f9 = await makeFixture();
    f9.store.updatePiece(f9.run.id, 'p1', { state: 'implementing' });
    await byocPieces(f9.makeCtx(), vi.fn(async () => {}));
    expect(f9.store.pieces(f9.run.id)[0]!.blocker).toBe('implementer_failed');

    // Non-moving blocker settles immediately
    await byocPieces(f9.makeCtx(), vi.fn(async () => {}));
    expect(f9.store.run(f9.run.id)!.attentionCode).toBe('PIECES_BLOCKED');

    // Multi-piece progress (completed, skipped, current, upcoming), implementer & reviewer COMPARE_INCOMPLETE,
    // reviewer missing/inactive session & missing turn, requestReview & requestFix missing base branch & incompatible plan
    const f10 = await makeFixture();
    const multiPlan: Plan = {
      ...approvedPlan,
      pieces: [
        { ...approvedPlan.pieces[0]!, id: 'p0', title: 'Done piece' },
        { ...approvedPlan.pieces[0]!, id: 'p1', title: 'Current piece' },
        { ...approvedPlan.pieces[0]!, id: 'p2', title: 'Skipped piece' },
        { ...approvedPlan.pieces[0]!, id: 'p3', title: 'Upcoming piece' },
      ],
    };
    f10.db.prepare('UPDATE run_plan_revisions SET plan_json = ? WHERE run_id = ?').run(JSON.stringify(multiPlan), f10.run.id);
    f10.db.prepare('DELETE FROM run_pieces WHERE run_id = ?').run(f10.run.id);
    f10.store.createPieces(f10.run.id, multiPlan);
    f10.store.updatePiece(f10.run.id, 'p0', { state: 'ready' });
    f10.store.updatePiece(f10.run.id, 'p2', { state: 'skipped' });
    await byocPieces(f10.makeCtx(), vi.fn(async () => {}));
    const impl10 = f10.store.activeSession(f10.run.id, 'implementer', 'p1')!;
    // Implementer COMPARE_INCOMPLETE
    f10.leases.get(impl10.id)!.state = 'completed';
    f10.store.updateLocalTurn(impl10.id, { status: 'completed', resultSha: 'f'.repeat(40) });
    await byocPieces(f10.makeCtx(), vi.fn(async () => {}));
    expect(f10.store.run(f10.run.id)?.attentionCode).toBe('PHASE_DIFF_INCOMPLETE');

    // Reviewer missing active session -> blocks reviewer_failed
    const f11 = await makeFixture();
    f11.store.updatePiece(f11.run.id, 'p1', { state: 'in_review' });
    const deadRev = f11.store.addSession({
      runId: f11.run.id, pieceId: 'p1', role: 'reviewer', workMode: 'byoc', model: 'claude-sonnet-4',
      reasoningEffort: null, sessionId: null, headSha: f11.planSha, pendingTurnId: 'review_piece',
    });
    f11.store.addRound({ runId: f11.run.id, pieceId: 'p1', headSha: f11.planSha, reviewerSession: deadRev.id });
    f11.store.updateSession(deadRev.id, { active: false });
    await byocPieces(f11.makeCtx(), vi.fn(async () => {}));
    expect(f11.store.pieces(f11.run.id)[0]!.blocker).toBe('reviewer_failed');

    // Reviewer missing localTurn & COMPARE_INCOMPLETE
    const f12 = await makeFixture();
    f12.store.updatePiece(f12.run.id, 'p1', { state: 'in_review' });
    const noTurnRev = f12.store.addSession({
      runId: f12.run.id, pieceId: 'p1', role: 'reviewer', workMode: 'byoc', model: 'claude-sonnet-4',
      reasoningEffort: null, sessionId: null, headSha: f12.planSha, pendingTurnId: 'review_piece',
    });
    f12.store.addRound({ runId: f12.run.id, pieceId: 'p1', headSha: f12.planSha, reviewerSession: noTurnRev.id });
    await byocPieces(f12.makeCtx(), vi.fn(async () => {}));
    expect(f12.store.pieces(f12.run.id)[0]!.blocker).toBe('reviewer_failed');

    f12.store.updatePiece(f12.run.id, 'p1', { blocker: null });
    await byocPieces(f12.makeCtx(), vi.fn(async () => {}));
    const incRev = f12.store.activeSession(f12.run.id, 'reviewer', 'p1')!;
    f12.leases.get(incRev.id)!.state = 'completed';
    f12.store.updateLocalTurn(incRev.id, { status: 'completed', resultSha: 'e'.repeat(40) });
    await byocPieces(f12.makeCtx(), vi.fn(async () => {}));
    expect(f12.store.run(f12.run.id)?.attentionCode).toBe('PHASE_DIFF_INCOMPLETE');

    // requestReview & requestFix missing baseSha
    const f13 = await makeFixture();
    delete f13.ports.state.pulls[0]!.baseSha;
    f13.ports.state.branchHeads.delete('main');
    f13.store.updatePiece(f13.run.id, 'p1', { state: 'in_review' });
    await byocPieces(f13.makeCtx(), vi.fn(async () => {}));
    expect(f13.store.pieces(f13.run.id)[0]!.blocker).toBe('reviewer_failed');

    // requestFix missing baseSha
    const f14 = await makeFixture();
    await f14.postReview('changes_requested');
    delete f14.ports.state.pulls[0]!.baseSha;
    f14.ports.state.branchHeads.delete('main');
    await byocPieces(f14.makeCtx(), vi.fn(async () => {}));
    expect(f14.store.pieces(f14.run.id)[0]!.blocker).toBe('implementer_failed');

    // requestReview incompatible plan retires active session
    const f15 = await makeFixture();
    f15.store.addSession({
      runId: f15.run.id, pieceId: 'p1', role: 'implementer', workMode: 'byoc', model: 'gpt-5',
      reasoningEffort: null, sessionId: null, headSha: f15.planSha, pendingTurnId: 'implement_piece',
    });
    f15.store.updatePiece(f15.run.id, 'p1', { state: 'in_review' });
    f15.db.prepare('UPDATE run_plan_revisions SET plan_json = ? WHERE run_id = ?').run(JSON.stringify({ summary: 'x', pieces: [] }), f15.run.id);
    await byocPieces(f15.makeCtx(), vi.fn(async () => {}));
    expect(f15.store.run(f15.run.id)!.attentionCode).toBe('PLAN_INCOMPATIBLE');
    expect(f15.store.sessions(f15.run.id).every((s) => !s.active)).toBe(true);
  });

  it('covers missing localTurn on implementer, requestFix incompatible plan, head drift retiring active fix, unverified reviews, closed PR early return, and missing piece in approved plan', async () => {
    // 1. Implementer active session with missing localTurn -> blocks implementer_failed
    const f1 = await makeFixture();
    f1.store.updatePiece(f1.run.id, 'p1', { state: 'implementing' });
    f1.store.addSession({
      runId: f1.run.id, pieceId: 'p1', role: 'implementer', workMode: 'byoc', model: 'gpt-5',
      reasoningEffort: null, sessionId: null, headSha: f1.planSha, pendingTurnId: 'implement_piece',
    });
    await byocPieces(f1.makeCtx(), vi.fn(async () => {}));
    expect(f1.store.pieces(f1.run.id)[0]!.blocker).toBe('implementer_failed');

    // 2. requestFix on incompatible plan holds PLAN_INCOMPATIBLE
    const f2 = await makeFixture();
    await f2.postReview('changes_requested');
    f2.db.prepare('UPDATE run_plan_revisions SET plan_json = ? WHERE run_id = ?').run(JSON.stringify({ summary: 'bad', pieces: [] }), f2.run.id);
    await byocPieces(f2.makeCtx(), vi.fn(async () => {}));
    expect(f2.store.run(f2.run.id)!.attentionCode).toBe('PLAN_INCOMPATIBLE');

    // 3. Head drift in actOnVerdict retires an active implementer fix session
    const f3 = await makeFixture();
    f3.store.updatePiece(f3.run.id, 'p1', { state: 'in_review' });
    const rev3 = f3.store.addSession({
      runId: f3.run.id, pieceId: 'p1', role: 'reviewer', workMode: 'byoc', model: 'claude-sonnet-4',
      reasoningEffort: null, sessionId: null, headSha: f3.planSha, pendingTurnId: 'review_piece',
    });
    const activeFix = f3.store.addSession({
      runId: f3.run.id, pieceId: 'p1', role: 'implementer', workMode: 'byoc', model: 'gpt-5',
      reasoningEffort: null, sessionId: null, headSha: f3.planSha, pendingTurnId: 'fix_piece',
    });
    f3.store.addRound({ runId: f3.run.id, pieceId: 'p1', headSha: f3.planSha, reviewerSession: rev3.id });
    f3.store.updateRound(f3.run.id, 'p1', 1, {
      state: 'posted',
      verdict: { verdict: 'approve', findings: [] },
    });
    f3.setPullHead('a'.repeat(39) + '1', { 'README.md': '# moved', 'docs/plans/issue-42/plan.md': '# plan' });
    await byocPieces(f3.makeCtx(), vi.fn(async () => {}));
    expect(f3.store.sessions(f3.run.id).find((s) => s.id === activeFix.id)!.active).toBe(false);

    // 4. A legacy unverified verdict at the limit is not an acceptance opportunity.
    const f4 = await makeFixture();
    f4.store.updatePiece(f4.run.id, 'p1', { state: 'in_review', roundsUsed: 2 });
    const rev4 = f4.store.addSession({
      runId: f4.run.id, pieceId: 'p1', role: 'reviewer', workMode: 'byoc', model: 'claude-sonnet-4',
      reasoningEffort: null, sessionId: null, headSha: f4.planSha, pendingTurnId: 'review_piece',
    });
    f4.store.addRound({ runId: f4.run.id, pieceId: 'p1', headSha: f4.planSha, reviewerSession: rev4.id });
    f4.store.updateRound(f4.run.id, 'p1', 1, {
      state: 'posted',
      verdict: { verdict: 'changes_requested', findings: [{ severity: 'medium', path: 'src/a.ts', summary: 'x', suggestion: 'y' }] },
    });
    f4.store.updateSession(rev4.id, { active: false });
    await byocPieces(f4.makeCtx(), vi.fn(async () => {}));
    expect(f4.store.pieces(f4.run.id)[0]).toMatchObject({ state: 'in_review', blocker: 'reviewer_failed' });
    expect(f4.store.reviewControl(f4.run.id, 'p1')).toBeNull();

    // 5. Closed PR exits byocPieces immediately without advancing
    const f5 = await makeFixture();
    f5.ports.state.pulls[0]!.state = 'closed';
    await byocPieces(f5.makeCtx(), vi.fn(async () => {}));
    expect(f5.byoc.enqueueLease).not.toHaveBeenCalled();

    // 6. V2/V1 approved plan missing current piece ID -> PLAN_INCOMPATIBLE
    const f6 = await makeFixture();
    f6.db.prepare('UPDATE run_plan_revisions SET plan_json = ? WHERE run_id = ?').run(
      JSON.stringify({ ...approvedPlan, pieces: [{ ...approvedPlan.pieces[0]!, id: 'other' }] }),
      f6.run.id,
    );
    await byocPieces(f6.makeCtx(), vi.fn(async () => {}));
    expect(f6.store.run(f6.run.id)!.attentionCode).toBe('PLAN_INCOMPATIBLE');

    const f7 = await makeFixture();
    f7.db.prepare('UPDATE run_plan_revisions SET plan_json = ? WHERE run_id = ?').run(
      JSON.stringify({
        summary: 'Legacy v1',
        pieces: [{ id: 'other', title: 'Other', scope: 's', acceptanceChecks: ['a'], dependsOn: [] }],
      }),
      f7.run.id,
    );
    await byocPieces(f7.makeCtx(), vi.fn(async () => {}));
    expect(f7.store.run(f7.run.id)!.attentionCode).toBe('PLAN_INCOMPATIBLE');

    // 7. Revising piece with failed turn marks revising round failed
    const f8 = await makeFixture();
    const rev8 = f8.store.addSession({
      runId: f8.run.id, pieceId: 'p1', role: 'reviewer', workMode: 'byoc', model: 'claude-sonnet-4',
      reasoningEffort: null, sessionId: null, headSha: f8.planSha, pendingTurnId: null,
    });
    f8.store.updateSession(rev8.id, { active: false });
    f8.store.addRound({ runId: f8.run.id, pieceId: 'p1', headSha: f8.planSha, reviewerSession: rev8.id });
    f8.store.updateRound(f8.run.id, 'p1', 1, {
      state: 'followed_up',
      counted: true,
      verdict: { verdict: 'changes_requested', findings: [] },
    });
    f8.store.updatePiece(f8.run.id, 'p1', { state: 'revising', roundsUsed: 1 });
    const fix8 = f8.store.addSession({
      runId: f8.run.id, pieceId: 'p1', role: 'implementer', workMode: 'byoc', model: 'gpt-5',
      reasoningEffort: null, sessionId: null, headSha: f8.planSha, pendingTurnId: 'fix_piece',
    });
    f8.store.addLocalTurn({ sessionRowId: fix8.id, runId: f8.run.id, passKind: 'fix_piece', baseSha: f8.planSha });
    f8.store.updateLocalTurn(fix8.id, { status: 'failed', errorNote: null });
    await byocPieces(f8.makeCtx(), vi.fn(async () => {}));
    expect(f8.store.rounds(f8.run.id, 'p1')[0]!.state).toBe('failed');

    // 8. Empty headRef falls back to byocBranchName and null reasoningEffort falls back to ''
    const f9 = await makeFixture();
    f9.ports.state.pulls[0]!.headRef = '';
    f9.db.prepare('UPDATE runs SET implementer_effort = NULL WHERE id = ?').run(f9.run.id);
    await byocPieces(f9.makeCtx(), vi.fn(async () => {}));
    expect(vi.mocked(f9.byoc.enqueueLease).mock.calls[0]![0].offer.branchName).toBe(byocBranchName(42, f9.run.id));
    expect(vi.mocked(f9.byoc.enqueueLease).mock.calls[0]![0].offer.reasoningEffort).toBe('');

    // 9. actOnVerdict: second pending-check tick keeps existing checksWaitStartedAt; awaiting_approval clears it; stopping during readChecks exits cleanly
    const f10 = await makeFixture();
    const head10 = await f10.postReview('approve');
    f10.ports.state.checkRuns.set(head10, [{ name: 'ci', status: 'in_progress', conclusion: null, url: null }]);
    await byocPieces(f10.makeCtx(), vi.fn(async () => {}));
    const firstWait = f10.store.pieces(f10.run.id)[0]!.checksWaitStartedAt;
    expect(firstWait).not.toBeNull();
    // Second pending tick leaves checksWaitStartedAt unchanged
    await byocPieces(f10.makeCtx(), vi.fn(async () => {}));
    expect(f10.store.pieces(f10.run.id)[0]!.checksWaitStartedAt).toBe(firstWait);
    // Switching to awaiting_approval clears checksWaitStartedAt to null
    f10.ports.state.checkRuns.delete(head10);
    f10.ports.state.workflowRuns.push({
      id: 'wf-gate', status: 'waiting', conclusion: null, event: 'pull_request',
      headSha: head10, pullNumbers: [f10.ports.state.pulls[0]!.number], url: null,
    });
    await byocPieces(f10.makeCtx(), vi.fn(async () => {}));
    expect(f10.store.pieces(f10.run.id)[0]!.checksWaitStartedAt).toBeNull();
    // Transitioning to stopping during readChecks aborts actOnVerdict cleanly
    const origWf = f10.ports.github.workflowRuns.bind(f10.ports.github);
    vi.spyOn(f10.ports.github, 'workflowRuns').mockImplementationOnce(async (sha) => {
      f10.store.transition(f10.run.id, ['working', 'needs_attention'], 'stopping');
      return origWf(sha);
    });
    await byocPieces(f10.makeCtx(), vi.fn(async () => {}));
    expect(f10.store.run(f10.run.id)!.state).toBe('stopping');

    // 10. Parked run with moving blocker (agent_waiting) unparks in settle() once implementer finishes
    const f11 = await makeFixture();
    await byocPieces(f11.makeCtx(), vi.fn(async () => {}));
    const impl11 = f11.store.activeSession(f11.run.id, 'implementer', 'p1')!;
    const sha11 = 'a'.repeat(39) + '9';
    f11.setPullHead(sha11, {
      'README.md': '# repo',
      'docs/plans/issue-42/plan.md': '# plan',
      'src/ok.ts': 'export const x = 1;',
    });
    f11.leases.get(impl11.id)!.state = 'completed';
    f11.store.updateLocalTurn(impl11.id, { status: 'completed', resultSha: sha11 });
    f11.store.updatePiece(f11.run.id, 'p1', { blocker: 'agent_waiting' });
    f11.store.transition(f11.run.id, ['working'], 'needs_attention', { attentionCode: 'PIECES_BLOCKED', attentionNote: null });
    await byocPieces(f11.makeCtx(), vi.fn(async () => {}));
    expect(f11.store.run(f11.run.id)!.state).toBe('working');

    // 11. Reviewer failed with null errorNote, empty headRef on requestReview & requestFix, and custom timeoutSecs
    const f12 = await makeFixture();
    f12.ports.state.pulls[0]!.headRef = '';
    f12.db.prepare("UPDATE runs SET reviewer_effort = 'medium' WHERE id = ?").run(f12.run.id);
    f12.store.updatePiece(f12.run.id, 'p1', { state: 'in_review' });
    await byocPieces({ ...f12.makeCtx(), timeoutSecs: 900 }, vi.fn(async () => {}));
    expect(vi.mocked(f12.byoc.enqueueLease).mock.calls[0]![0].offer).toMatchObject({
      branchName: byocBranchName(42, f12.run.id),
      reasoningEffort: 'medium',
      timeoutSecs: 900,
    });
    const rev12 = f12.store.activeSession(f12.run.id, 'reviewer', 'p1')!;
    f12.leases.get(rev12.id)!.state = 'failed';
    f12.store.updateLocalTurn(rev12.id, { status: 'failed', errorNote: null });
    await byocPieces(f12.makeCtx(), vi.fn(async () => {}));
    expect(f12.store.pieces(f12.run.id)[0]!.blocker).toBe('reviewer_failed');

    // requestFix with empty headRef
    await f12.postReview('changes_requested');
    await byocPieces(f12.makeCtx(), vi.fn(async () => {}));
    expect(vi.mocked(f12.byoc.enqueueLease).mock.calls[2]![0].offer.branchName).toBe(byocBranchName(42, f12.run.id));

    // launchPieceLease no-op when run transitions to stopping during resolveBaseSha
    const f13 = await makeFixture();
    delete f13.ports.state.pulls[0]!.baseSha;
    const origBranch13 = f13.ports.github.branch.bind(f13.ports.github);
    vi.spyOn(f13.ports.github, 'branch').mockImplementationOnce(async (ref) => {
      f13.store.transition(f13.run.id, ['working'], 'stopping');
      return origBranch13(ref);
    });
    await byocPieces(f13.makeCtx(), vi.fn(async () => {}));
    expect(f13.byoc.enqueueLease).not.toHaveBeenCalled();
  });
});
