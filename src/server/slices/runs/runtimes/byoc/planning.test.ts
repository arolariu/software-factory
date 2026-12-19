import type SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ByocLeaseRecord, NewByocLeaseInput } from '../../../runners/module.js';
import { openMigratedTestDb } from '../../../../core/persistence/test-db.test-helper.js';
import { createRunEffects } from '../../store/run-effects.js';
import { createRunStore } from '../../store/store.js';
import { createEffectsRunner } from '../../effects-runner.js';
import { createFakePorts, fakeBaseMainSha, seedRun } from '../../fake-ports.js';
import type { PhaseContext } from '../../phase.js';
import type { Plan } from '../../types.js';
import { byocBranchName, resolveInstructionPin, type ByocPhaseContext, type ByocRuntimePort } from './context.js';
import { byocPlanning } from './planning.js';

const databases: SQLite.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

const runnerId = '11111111-1111-4111-8111-111111111111';

const validPlan: Plan = {
  schemaVersion: 2,
  issueNumber: 42,
  summary: 'Encode cursor pagination and add docs.',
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

const validPlanMd = [
  '# Specification',
  '## Problem',
  'Large imports time out.',
  '## Goals',
  'Encode pagination cursor.',
  '## Non-goals',
  'No UI changes.',
  '## Approach',
  '```mermaid\nflowchart LR\n  A --> B\n```',
  '## Risks',
  'Validate cursor format.',
  '## Pieces',
  'See JSON.',
  `\`\`\`json\n${JSON.stringify(validPlan)}\n\`\`\``,
].join('\n\n');

const validAdrMd = [
  '# Decision',
  '## Context',
  'Large imports need stable cursors.',
  '## Decision',
  'Use base64url JSON cursors.',
  '## Alternatives',
  'Offset paging fails under concurrent writes.',
  '## Consequences',
  'Stable paging with low overhead.',
].join('\n\n');

function makeFixture() {
  const db = openMigratedTestDb();
  databases.push(db);
  let clock = 100_000;
  const now = () => clock;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const runner = createEffectsRunner({ effects, store, now });
  const ports = createFakePorts();
  ports.state.now = now;
  ports.state.files.set(fakeBaseMainSha, new Map([['README.md', '# repo']]));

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

  return {
    db,
    store,
    effects,
    ports,
    byoc,
    leases,
    run,
    makeCtx,
    advanceClock(ms: number) {
      clock += ms;
    },
  };
}

describe('byocPlanning', () => {
  it('holds oversized protected issue data before a session or lease is created', async () => {
    const { store, ports, run, byoc, makeCtx } = makeFixture();
    ports.state.issues[0]!.labels = ['x'.repeat(262_144)];
    await byocPlanning(makeCtx());
    expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED' });
    expect(store.sessions(run.id)).toHaveLength(0);
    expect(byoc.enqueueLease).not.toHaveBeenCalled();
  });

  it.each(['missing digest', 'missing manifest', 'different digest', 'missing required tool'])(
    'refuses a pin with %s without launching a turn',
    async (problem) => {
      const { store, byoc, run, makeCtx } = makeFixture();
      const ctx = makeCtx();
      ctx.instructionPin = (runId, role) => resolveInstructionPin({
        getDigest: () => problem === 'missing digest' ? null : 'bound',
        getManifest: () => problem === 'missing manifest' ? null : {
          digest: problem === 'different digest' ? 'changed' : 'bound',
          builtinTools: problem === 'missing required tool' ? [] : ['get_run_context'],
          files: [], mcpTools: [],
        },
      }, runId, role);
      await expect(byocPlanning(ctx)).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
      expect(byoc.enqueueLease).not.toHaveBeenCalled();
      expect(store.sessions(run.id)).toHaveLength(0);
    },
  );

  it.each([
    ['planner', 1_954, '5d82dc86625b9ad7b4823d87b208e0a2d5f9e7d53e3f3b744a7b9f5c47538fc8'],
    ['reviewer', 1_973, '7a16e4f1748ec99ca99acf54aef9435519ab01ff5e5d22f790268602498a67c0'],
  ] as const)('refuses a legacy %s skill only when its required ask_owner tool is missing', (role, size, sha256) => {
    const pin = (builtinTools: string[], hash: string = sha256) => resolveInstructionPin({
      getDigest: () => 'bound',
      getManifest: () => ({
        digest: 'bound', builtinTools, mcpTools: [],
        files: [{ path: `skills/factory-${role}/SKILL.md`, size, sha256: hash, mode: '100644' }],
      }),
    }, 'run', role);
    expect(() => pin(['get_run_context'])).toThrow(expect.objectContaining({
      attentionCode: 'BYOC_LOADOUT_INVALID',
      note: expect.stringMatching(/ask_owner.*Stop this run.*start a new run/),
    }));
    expect(pin(['get_run_context', 'ask_owner']).builtinTools).toContain('ask_owner');
    expect(pin(['get_run_context'], 'a'.repeat(64)).digest).toBe('bound');
  });

  it('intersects pinned factory tools with the actual runner role policy', () => {
    const tools = ['get_run_context', 'submit_plan', 'submit_review', 'report_progress', 'unavailable'];
    const pins = {
      getDigest: () => 'bound',
      getManifest: () => ({ digest: 'bound', builtinTools: tools, files: [], mcpTools: [] }),
    };
    expect(resolveInstructionPin(pins, 'run', 'planner').builtinTools).toEqual(['get_run_context']);
    expect(resolveInstructionPin(pins, 'run', 'reviewer').builtinTools).toEqual(['get_run_context']);
    expect(resolveInstructionPin(pins, 'run', 'implementer').builtinTools).toEqual(['get_run_context', 'report_progress']);
    expect(resolveInstructionPin(pins, 'run', 'resolver').builtinTools).toEqual(['get_run_context', 'report_progress']);
  });

  it('enqueues planner lease with allowedWritePrefixes, validates pushed plan via GitHub API, opens draft PR through run_effects, and transitions to awaiting_approval', async () => {
    const { store, effects, ports, byoc, leases, run, makeCtx } = makeFixture();
    const expectedBranch = byocBranchName(42, run.id);

    await byocPlanning(makeCtx());

    expect(byoc.enqueueLease).toHaveBeenCalledTimes(1);
    const enqueued = vi.mocked(byoc.enqueueLease).mock.calls[0]![0];
    expect(enqueued.role).toBe('planner');
    expect(enqueued.passKind).toBe('planner_initial');
    expect(enqueued.runnerId).toBe(runnerId);
    expect(enqueued.offer.branchName).toBe(expectedBranch);
    expect(enqueued.offer.pushBranch).toBe(true);
    expect(enqueued.offer.allowedWritePrefixes).toEqual(['docs/plans/issue-42/']);
    expect(enqueued.offer.loadoutDigest).toBe('digest-planner');
    expect(enqueued.offer.prompt).toContain('get_run_context');
    expect(enqueued.offer.prompt).toContain('ask_owner');
    expect(enqueued.offer.prompt.includes('no shell')).toBe(true);
    expect(/submit_plan|ask_requester|report_progress|report_finding/.test(enqueued.offer.prompt)).toBe(false);
    expect(enqueued.offer.instructions).toBe('');

    const plannerSession = store.activeSession(run.id, 'planner', null)!;
    expect(plannerSession.workMode).toBe('byoc');

    // While lease is active, tick waits without retiring the session.
    await byocPlanning(makeCtx());
    expect(store.run(run.id)!.state).toBe('planning');

    // Runner pushes valid plan docs and completes the lease.
    const planSha = '1'.repeat(40);
    ports.state.branchHeads.set(expectedBranch, planSha);
    ports.state.files.set(
      planSha,
      new Map([
        ['README.md', '# repo'],
        ['docs/plans/issue-42/plan.md', validPlanMd],
        ['docs/plans/issue-42/adr.md', validAdrMd],
      ]),
    );
    leases.get(plannerSession.id)!.state = 'completed';
    leases.get(plannerSession.id)!.resultSha = planSha;
    store.updateLocalTurn(plannerSession.id, { status: 'completed', resultSha: planSha });

    await byocPlanning(makeCtx());

    const after = store.run(run.id)!;
    expect(after.state).toBe('awaiting_approval');
    expect(after.pull).toMatchObject({ headSha: planSha, draft: true });
    expect(store.revisions(run.id)).toHaveLength(1);
    expect(store.revisions(run.id)[0]!.outsideFiles).toBe(0);
    expect(store.activeSession(run.id, 'planner', null)).toBeUndefined();
    expect(effects.all(run.id).some((e) => e.kind === 'create_pull' && e.state === 'confirmed')).toBe(true);
  });

  it('rejects a planner push modifying files outside docs/plans/issue-42/ without opening a PR', async () => {
    const { store, ports, leases, run, makeCtx } = makeFixture();
    const expectedBranch = byocBranchName(42, run.id);
    await byocPlanning(makeCtx());

    const plannerSession = store.activeSession(run.id, 'planner', null)!;
    const badSha = '2'.repeat(40);
    ports.state.branchHeads.set(expectedBranch, badSha);
    ports.state.files.set(
      badSha,
      new Map([
        ['README.md', '# repo'],
        ['docs/plans/issue-42/plan.md', validPlanMd],
        ['docs/plans/issue-42/adr.md', validAdrMd],
        ['src/secret.ts', 'leak'],
      ]),
    );
    leases.get(plannerSession.id)!.state = 'completed';
    store.updateLocalTurn(plannerSession.id, { status: 'completed', resultSha: badSha });

    await byocPlanning(makeCtx());

    const after = store.run(run.id)!;
    expect(after.state).toBe('needs_attention');
    expect(after.attentionCode).toBe('PLANNING_FAILED');
    expect(after.attentionNote).toContain('FORBIDDEN_PATH_MODIFIED');
    expect(after.attentionNote).toContain('src/secret.ts');
    expect(after.pull).toBeNull();
  });

  it('requests one planner_fix pass when plan documents are invalid, then holds PLAN_INVALID on second failure', async () => {
    const { store, ports, byoc, leases, run, makeCtx } = makeFixture();
    const expectedBranch = byocBranchName(42, run.id);
    await byocPlanning(makeCtx());

    const first = store.activeSession(run.id, 'planner', null)!;
    const sha1 = '3'.repeat(40);
    ports.state.branchHeads.set(expectedBranch, sha1);
    ports.state.files.set(
      sha1,
      new Map([
        ['README.md', '# repo'],
        ['docs/plans/issue-42/plan.md', '# broken plan'],
      ]),
    );
    leases.get(first.id)!.state = 'completed';
    store.updateLocalTurn(first.id, { status: 'completed', resultSha: sha1 });

    await byocPlanning(makeCtx());
    expect(store.run(run.id)!.state).toBe('planning');
    expect(store.run(run.id)!.planCorrectionUsed).toBe(true);
    expect(byoc.enqueueLease).toHaveBeenCalledTimes(2);
    expect(vi.mocked(byoc.enqueueLease).mock.calls[1]![0].passKind).toBe('planner_fix');

    const second = store.activeSession(run.id, 'planner', null)!;
    const sha2 = '4'.repeat(40);
    ports.state.branchHeads.set(expectedBranch, sha2);
    ports.state.files.set(
      sha2,
      new Map([
        ['README.md', '# repo'],
        ['docs/plans/issue-42/plan.md', '# still broken'],
      ]),
    );
    leases.get(second.id)!.state = 'completed';
    store.updateLocalTurn(second.id, { status: 'completed', resultSha: sha2 });

    await byocPlanning(makeCtx());
    expect(store.run(run.id)!.state).toBe('needs_attention');
    expect(store.run(run.id)!.attentionCode).toBe('PLAN_INVALID');
  });

  it('holds PLAN_UNCHANGED when planner completes without pushing a new commit', async () => {
    const { store, leases, run, makeCtx } = makeFixture();
    await byocPlanning(makeCtx());
    const planner = store.activeSession(run.id, 'planner', null)!;
    leases.get(planner.id)!.state = 'completed';
    store.updateLocalTurn(planner.id, { status: 'completed', resultSha: null });

    await byocPlanning(makeCtx());
    expect(store.run(run.id)!.state).toBe('needs_attention');
    expect(store.run(run.id)!.attentionCode).toBe('PLAN_UNCHANGED');
  });

  it('enqueues planner_revise when pendingFeedback is set on an existing PR', async () => {
    const { store, ports, byoc, run, makeCtx } = makeFixture();
    const branch = byocBranchName(42, run.id);
    const sha1 = '5'.repeat(40);
    ports.state.branchHeads.set(branch, sha1);
    ports.state.files.set(sha1, new Map([['README.md', '# repo']]));
    const pr = await ports.github.createPull({
      title: run.title,
      body: 'Closes #42',
      head: branch,
      base: 'main',
      draft: true,
    });
    store.setPull(run.id, { number: pr.number, url: pr.url, headSha: sha1, draft: true });
    store.transition(run.id, ['planning'], 'awaiting_approval');
    store.transition(run.id, ['awaiting_approval'], 'planning', { pendingFeedback: 'Split piece 1.' });

    await byocPlanning(makeCtx());
    const enqueued = vi.mocked(byoc.enqueueLease).mock.calls[0]![0];
    expect(enqueued.passKind).toBe('planner_revise');
    expect(enqueued.offer.headMustExist).toBe(true);
    expect(enqueued.offer.expectedHeadSha).toBe(sha1);
  });

  it('handles replan, interrupted/timed-out/failed leases, incomplete compare, missing issue/base, createPull failure, and PR revision update', async () => {
    // 1. Missing default branch
    const f1 = makeFixture();
    f1.ports.state.branchHeads.delete('main');
    await byocPlanning(f1.makeCtx());
    expect(f1.store.run(f1.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED' });

    // 2. Missing parent issue
    const f2 = makeFixture();
    f2.ports.state.issues = [];
    await byocPlanning(f2.makeCtx());
    expect(f2.store.run(f2.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED' });

    // 3. Interrupted lease (no active lease while turn is running)
    const f3 = makeFixture();
    await byocPlanning(f3.makeCtx());
    const p3 = f3.store.activeSession(f3.run.id, 'planner', null)!;
    f3.leases.delete(p3.id);
    await byocPlanning(f3.makeCtx());
    expect(f3.store.run(f3.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED' });
    expect(f3.store.localTurn(p3.id)!.errorCode).toBe('BYOC_SESSION_INTERRUPTED');

    // 4. Timed-out lease -> LOCAL_SESSION_TIMEOUT
    const f4 = makeFixture();
    await byocPlanning(f4.makeCtx());
    const p4 = f4.store.activeSession(f4.run.id, 'planner', null)!;
    f4.leases.get(p4.id)!.state = 'failed';
    f4.store.updateLocalTurn(p4.id, { status: 'timed_out', errorNote: 'Timed out' });
    await byocPlanning(f4.makeCtx());
    expect(f4.store.run(f4.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'LOCAL_SESSION_TIMEOUT' });

    // 5. Incomplete compare & create_pull refusal
    const f5 = makeFixture();
    await byocPlanning(f5.makeCtx());
    const p5 = f5.store.activeSession(f5.run.id, 'planner', null)!;
    const sha5 = '6'.repeat(40);
    f5.leases.get(p5.id)!.state = 'completed';
    f5.store.updateLocalTurn(p5.id, { status: 'completed', resultSha: sha5 });
    // sha5 is missing from ports.state.files -> compare returns complete: false
    await byocPlanning(f5.makeCtx());
    expect(f5.store.run(f5.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED' });

    // 6. create_pull refusal
    const f6 = makeFixture();
    const b6 = byocBranchName(42, f6.run.id);
    await byocPlanning(f6.makeCtx());
    const p6 = f6.store.activeSession(f6.run.id, 'planner', null)!;
    const sha6 = '7'.repeat(40);
    f6.ports.state.branchHeads.set(b6, sha6);
    f6.ports.state.files.set(sha6, new Map([
      ['README.md', '# repo'],
      ['docs/plans/issue-42/plan.md', validPlanMd],
      ['docs/plans/issue-42/adr.md', validAdrMd],
    ]));
    f6.leases.get(p6.id)!.state = 'completed';
    f6.store.updateLocalTurn(p6.id, { status: 'completed', resultSha: sha6 });
    f6.ports.fault('github.createPull', 'refuse', 'ACCESS_DENIED');
    await byocPlanning(f6.makeCtx());
    expect(f6.store.run(f6.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED' });

    // 7. Replan on existing PR + completing revision 2 without creating a new PR
    const f7 = makeFixture();
    const b7 = byocBranchName(42, f7.run.id);
    const sha7a = '8'.repeat(40);
    const sha7b = '9'.repeat(40);
    f7.ports.state.branchHeads.set(b7, sha7a);
    f7.ports.state.files.set(sha7a, new Map([['README.md', '# repo']]));
    const pr7 = await f7.ports.github.createPull({
      title: f7.run.title, body: 'Closes #42', head: b7, base: 'main', draft: true,
    });
    f7.store.setPull(f7.run.id, { number: pr7.number, url: pr7.url, headSha: sha7a, draft: true });
    await byocPlanning(f7.makeCtx());
    expect(vi.mocked(f7.byoc.enqueueLease).mock.calls[0]![0].passKind).toBe('planner_replan');

    const p7 = f7.store.activeSession(f7.run.id, 'planner', null)!;
    f7.ports.state.branchHeads.set(b7, sha7b);
    f7.ports.state.pulls[0]!.headSha = sha7b;
    f7.ports.state.files.set(sha7b, new Map([
      ['README.md', '# repo'],
      ['docs/plans/issue-42/plan.md', validPlanMd],
      ['docs/plans/issue-42/adr.md', validAdrMd],
    ]));
    f7.leases.get(p7.id)!.state = 'completed';
    f7.store.updateLocalTurn(p7.id, { status: 'completed', resultSha: sha7b });
    await byocPlanning(f7.makeCtx());
    expect(f7.store.run(f7.run.id)).toMatchObject({ state: 'awaiting_approval', pull: { number: pr7.number, headSha: sha7b } });

    // 8. Missing localTurn retires active session cleanly, and closed PR settles planning
    const f8 = makeFixture();
    const b8 = byocBranchName(42, f8.run.id);
    f8.ports.state.branchHeads.set(b8, 'a'.repeat(40));
    const pr8 = await f8.ports.github.createPull({
      title: f8.run.title, body: 'Closes #42', head: b8, base: 'main', draft: true,
    });
    f8.store.setPull(f8.run.id, { number: pr8.number, url: pr8.url, headSha: 'a'.repeat(40), draft: true });
    f8.store.addSession({
      runId: f8.run.id, pieceId: null, role: 'planner', workMode: 'byoc', model: 'gpt-5',
      reasoningEffort: null, sessionId: null, headSha: 'a'.repeat(40), pendingTurnId: 'planner_initial',
    });
    await byocPlanning(f8.makeCtx());
    expect(f8.store.activeSession(f8.run.id, 'planner', null)).toBeUndefined();

    f8.ports.state.pulls[0]!.state = 'closed';
    await byocPlanning(f8.makeCtx());
    expect(f8.store.run(f8.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PULL_CLOSED' });

    // 9. Missing adr.md -> ADR_FILE_MISSING note, failed lease -> PLANNING_FAILED, and planner_fix missing base branch
    const f9 = makeFixture();
    const b9 = byocBranchName(42, f9.run.id);
    await byocPlanning(f9.makeCtx());
    const p9 = f9.store.activeSession(f9.run.id, 'planner', null)!;
    const sha9 = 'b'.repeat(40);
    f9.ports.state.branchHeads.set(b9, sha9);
    f9.ports.state.files.set(sha9, new Map([
      ['README.md', '# repo'],
      ['docs/plans/issue-42/plan.md', validPlanMd],
    ]));
    f9.leases.get(p9.id)!.state = 'completed';
    f9.store.updateLocalTurn(p9.id, { status: 'completed', resultSha: sha9 });
    // Trigger missing base branch during planner_fix
    f9.ports.state.branchHeads.delete('main');
    await byocPlanning(f9.makeCtx());
    expect(f9.store.run(f9.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED' });

    // Failed lease status -> PLANNING_FAILED
    const f10 = makeFixture();
    await byocPlanning(f10.makeCtx());
    const p10 = f10.store.activeSession(f10.run.id, 'planner', null)!;
    f10.leases.get(p10.id)!.state = 'failed';
    f10.store.updateLocalTurn(p10.id, { status: 'failed', errorNote: 'Runner crashed' });
    await byocPlanning(f10.makeCtx());
    expect(f10.store.run(f10.run.id)).toMatchObject({
      state: 'needs_attention',
      attentionCode: 'PLANNING_FAILED',
      attentionNote: 'Runner crashed',
    });
    // Repeat hold with same code/note is idempotent
    f10.store.addSession({
      runId: f10.run.id, pieceId: null, role: 'planner', workMode: 'byoc', model: 'gpt-5',
      reasoningEffort: null, sessionId: null, headSha: fakeBaseMainSha, pendingTurnId: 'planner_initial',
    });
    const p10b = f10.store.activeSession(f10.run.id, 'planner', null)!;
    f10.store.addLocalTurn({ sessionRowId: p10b.id, runId: f10.run.id, passKind: 'planner_initial', baseSha: fakeBaseMainSha });
    f10.store.updateLocalTurn(p10b.id, { status: 'failed', errorNote: 'Runner crashed' });
    await byocPlanning(f10.makeCtx());
    expect(f10.store.run(f10.run.id)!.attentionNote).toBe('Runner crashed');
  });

  it('covers active lease wait, existing branch head, PLAN_FILE_MISSING note, oversized instructions, uncertain createPull, and missing PR fetch', async () => {
    // 1. Active lease while turn is queued/running waits without interrupting, and existing run branch sets headMustExist=true even before run.pull is recorded
    const f1 = makeFixture();
    const b1 = byocBranchName(42, f1.run.id);
    f1.ports.state.branchHeads.set(b1, 'c'.repeat(40));
    await byocPlanning(f1.makeCtx());
    expect(vi.mocked(f1.byoc.enqueueLease).mock.calls[0]![0].offer).toMatchObject({
      expectedHeadSha: 'c'.repeat(40),
      headMustExist: true,
    });
    await byocPlanning(f1.makeCtx());
    expect(f1.byoc.enqueueLease).toHaveBeenCalledTimes(1);

    // 2. PLAN_FILE_MISSING note rewrite during planner_fix
    const f2 = makeFixture();
    const b2 = byocBranchName(42, f2.run.id);
    await byocPlanning(f2.makeCtx());
    const p2 = f2.store.activeSession(f2.run.id, 'planner', null)!;
    const sha2 = 'd'.repeat(40);
    f2.ports.state.branchHeads.set(b2, sha2);
    f2.ports.state.files.set(sha2, new Map([
      ['README.md', '# repo'],
      ['docs/plans/issue-42/adr.md', validAdrMd],
    ]));
    f2.leases.get(p2.id)!.state = 'completed';
    f2.store.updateLocalTurn(p2.id, { status: 'completed', resultSha: sha2 });
    await byocPlanning(f2.makeCtx());
    expect(f2.store.localTurn(p2.id)!.errorNote).toContain('plan.md');

    // 3. Uncertain create_pull effect holds without transitioning to awaiting_approval
    const f3 = makeFixture();
    const b3 = byocBranchName(42, f3.run.id);
    await byocPlanning(f3.makeCtx());
    const p3 = f3.store.activeSession(f3.run.id, 'planner', null)!;
    const sha3 = 'e'.repeat(40);
    f3.ports.state.branchHeads.set(b3, sha3);
    f3.ports.state.files.set(sha3, new Map([
      ['README.md', '# repo'],
      ['docs/plans/issue-42/plan.md', validPlanMd],
      ['docs/plans/issue-42/adr.md', validAdrMd],
    ]));
    f3.leases.get(p3.id)!.state = 'completed';
    f3.store.updateLocalTurn(p3.id, { status: 'completed', resultSha: sha3 });
    f3.ports.fault('github.createPull', 'refuse', 'PROVIDER_ERROR');
    await byocPlanning(f3.makeCtx());
    expect(f3.store.run(f3.run.id)!.state).not.toBe('awaiting_approval');

    // 4. github.pull returning null after createPull throws PROVIDER_ERROR
    const f4 = makeFixture();
    const b4 = byocBranchName(42, f4.run.id);
    await byocPlanning(f4.makeCtx());
    const p4 = f4.store.activeSession(f4.run.id, 'planner', null)!;
    const sha4 = 'f'.repeat(40);
    f4.ports.state.branchHeads.set(b4, sha4);
    f4.ports.state.files.set(sha4, new Map([
      ['README.md', '# repo'],
      ['docs/plans/issue-42/plan.md', validPlanMd],
      ['docs/plans/issue-42/adr.md', validAdrMd],
    ]));
    f4.leases.get(p4.id)!.state = 'completed';
    f4.store.updateLocalTurn(p4.id, { status: 'completed', resultSha: sha4 });
    vi.spyOn(f4.ports.github, 'pull').mockResolvedValueOnce(null);
    await expect(byocPlanning(f4.makeCtx())).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });

    // 5. Existing PR disappears between watchByocPull and final fetch -> throws PROVIDER_ERROR
    const f5 = makeFixture();
    const b5 = byocBranchName(42, f5.run.id);
    const sha5a = '1'.repeat(40);
    const sha5b = '2'.repeat(40);
    f5.ports.state.branchHeads.set(b5, sha5a);
    f5.ports.state.files.set(sha5a, new Map([['README.md', '# repo']]));
    const pr5 = await f5.ports.github.createPull({
      title: f5.run.title, body: 'Closes #42', head: b5, base: 'main', draft: true,
    });
    f5.store.setPull(f5.run.id, { number: pr5.number, url: pr5.url, headSha: sha5a, draft: true });
    await byocPlanning(f5.makeCtx());
    const p5 = f5.store.activeSession(f5.run.id, 'planner', null)!;
    f5.ports.state.branchHeads.set(b5, sha5b);
    f5.ports.state.files.set(sha5b, new Map([
      ['README.md', '# repo'],
      ['docs/plans/issue-42/plan.md', validPlanMd],
      ['docs/plans/issue-42/adr.md', validAdrMd],
    ]));
    f5.leases.get(p5.id)!.state = 'completed';
    f5.store.updateLocalTurn(p5.id, { status: 'completed', resultSha: sha5b });
    const origPull5 = f5.ports.github.pull.bind(f5.ports.github);
    let pullCalls5 = 0;
    vi.spyOn(f5.ports.github, 'pull').mockImplementation(async (num) => {
      pullCalls5 += 1;
      return pullCalls5 === 1 ? origPull5(num) : null;
    });
    await expect(byocPlanning(f5.makeCtx())).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });

    // 6. Non-planning state during launchPlannerLease is a clean no-op
    const f6 = makeFixture();
    f6.store.transition(f6.run.id, ['planning'], 'stopping');
    await byocPlanning(f6.makeCtx());
    expect(f6.byoc.enqueueLease).not.toHaveBeenCalled();

    // 7. Planner with null reasoningEffort falls back to empty string in offer
    const f8 = makeFixture();
    f8.db.prepare('UPDATE runs SET planner_effort = NULL WHERE id = ?').run(f8.run.id);
    await byocPlanning(f8.makeCtx());
    expect(vi.mocked(f8.byoc.enqueueLease).mock.calls[0]![0].offer.reasoningEffort).toBe('');
  });
});
