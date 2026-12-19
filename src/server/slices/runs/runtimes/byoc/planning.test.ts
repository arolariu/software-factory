import type SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ByocLeaseRecord, NewByocLeaseInput } from '../../../runners/module.js';
import { openMigratedTestDb } from '../../../../core/persistence/test-db.test-helper.js';
import { createRunEffects } from '../../store/run-effects.js';
import { createRunStore } from '../../store/store.js';
import { createRunCommands } from '../../commands/commands.js';
import { createRunEngine } from '../../engine/engine.js';
import { createEffectsRunner } from '../../effects-runner.js';
import { createFakePorts, fakeBaseMainSha, seedRun } from '../../fake-ports.js';
import type { PhaseContext } from '../../phase.js';
import type { Plan } from '../../types.js';
import { byocBranchName, resolveInstructionPin, type ByocPhaseContext, type ByocRuntimePort } from './context.js';
import { byocPlanning } from './planning.js';
import { byocWatch } from './watch.js';
import { recheckScope } from '../../phase-handoffs.js';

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
  ports.github.compareAncestry = async (base, head) => {
    if (base === head) return 'identical';
    return ports.state.files.has(base) && ports.state.files.has(head) ? 'ahead' : null;
  };
  ports.github.pullFiles = async (number) => {
    const pull = ports.state.pulls.find((item) => item.number === number)!;
    return ports.github.compare(pull.baseSha!, pull.headSha);
  };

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
    recordInitialPlanner() {
      const row = store.addSession({
        runId: run.id, role: 'planner', pieceId: null, workMode: 'byoc', model: run.planner.model, reasoningEffort: null,
        sessionId: null, headSha: fakeBaseMainSha, pendingTurnId: null,
      });
      store.updateSession(row.id, { active: false });
    },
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

    const unused = async (): Promise<never> => { throw new Error('Unexpected admission'); };
    const engine = createRunEngine({ store, effects, access: { open: async () => ports } });
    const commands = createRunCommands({
      store, effects, withCurrentRun: engine.withCurrentRun, access: () => 'valid', requestKey: new Uint8Array(32),
      capabilities: { options: unused, admit: unused, offered: () => true },
    });
    await commands.decide({ id: run.requesterId }, run.id, { decision: 'approve', requestId: 'approve', revision: 1 });
    expect(store.run(run.id)?.state).toBe('working');
    expect(store.pieces(run.id).map((piece) => piece.pieceId)).toEqual(['p1']);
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
    expect(after.attentionCode).toBe('PHASE_SCOPE_INVALID');
    expect(store.scopeHold(run.id)).toMatchObject({
      baseSha: fakeBaseMainSha, branchName: expectedBranch, pullNumber: null, paths: ['src/secret.ts'],
    });
    expect(after.pull).toBeNull();
  });

  describe('publication boundaries', () => {
    it.each(['incomplete', 'unchanged', 'diverged', 'changed'] as const)('checks each revision against both its predecessor and original base (%s)', async (revision) => {
      const f = makeFixture();
      const id = f.run.id;
      const branch = byocBranchName(42, id);
      const publish = async (head: string, plan: string) => {
        await byocPlanning(f.makeCtx());
        const row = f.store.activeSession(id, 'planner', null)!;
        f.ports.state.files.set(head, new Map([
          ['README.md', '# repo'], ['docs/plans/issue-42/plan.md', plan], ['docs/plans/issue-42/adr.md', `${validAdrMd}\n${head}`],
        ]));
        f.ports.state.branchHeads.set(branch, head);
        if (f.ports.state.pulls[0]) f.ports.state.pulls[0].headSha = head;
        f.leases.get(row.id)!.state = 'completed';
        f.store.updateLocalTurn(row.id, { status: 'completed', resultSha: head });
        await byocPlanning(f.makeCtx());
      };
      const first = 'a'.repeat(40);
      await publish(first, validPlanMd);
      f.store.decideRevision(id, 1, 'request_changes', 'Make this concrete');
      f.store.transition(id, ['awaiting_approval'], 'planning', { pendingFeedback: 'Make this concrete' });
      if (revision === 'incomplete') {
        const read = f.ports.github.fileAt;
        vi.spyOn(f.ports.github, 'fileAt').mockImplementation((path, ref) =>
          ref === first ? Promise.resolve(null) : read(path, ref));
      } else if (revision === 'diverged') {
        const compare = f.ports.github.compare;
        vi.spyOn(f.ports.github, 'compare').mockImplementation((base, head) =>
          compare(base === first ? fakeBaseMainSha : base, head));
      }
      const unchanged = revision === 'unchanged' || revision === 'diverged';
      await publish('b'.repeat(40), unchanged ? validPlanMd : validPlanMd.replace('Large imports time out.', 'Large imports exceed the timeout.'));
      expect(f.store.revisions(id)).toHaveLength(revision === 'changed' ? 2 : 1);
      expect(f.store.run(id)?.attentionCode).toBe(unchanged ? 'PLAN_UNCHANGED'
        : revision === 'incomplete' ? 'PHASE_DIFF_INCOMPLETE' : null);
    });

    it('does not approve a pushed proposal whose history replaced the original branch', async () => {
      const f = makeFixture();
      await byocPlanning(f.makeCtx());
      const row = f.store.activeSession(f.run.id, 'planner', null)!;
      const head = 'b'.repeat(40);
      f.ports.state.branchHeads.set(byocBranchName(42, f.run.id), head);
      f.ports.state.files.set(head, new Map([
        ['README.md', '# repo'], ['docs/plans/issue-42/plan.md', validPlanMd], ['docs/plans/issue-42/adr.md', validAdrMd],
      ]));
      f.leases.get(row.id)!.state = 'completed';
      f.store.updateLocalTurn(row.id, { status: 'completed', resultSha: head });
      vi.spyOn(f.ports.github, 'compareAncestry').mockResolvedValue('diverged');
      await byocPlanning(f.makeCtx());
      expect(f.store.run(f.run.id)?.attentionCode).toBe('PHASE_DIFF_INCOMPLETE');
      await recheckScope(f.makeCtx().phaseCtx, f.store.scopeHold(f.run.id)!);
      expect(f.store.run(f.run.id)?.state).toBe('needs_attention');
      expect(f.ports.state.pulls).toHaveLength(0);
    });

    it('checks a corrective commit against the original base even when it starts on a dirty run branch', async () => {
      const { store, ports, leases, run, makeCtx } = makeFixture();
      const branch = byocBranchName(42, run.id);
      const dirty = '1'.repeat(40);
      const next = '2'.repeat(40);
      const files = new Map([['README.md', '# repo'], ['src/extra.ts', 'outside']]);
      ports.state.files.set(dirty, files);
      ports.state.branchHeads.set(branch, dirty);
      await byocPlanning(makeCtx());
      const planner = store.activeSession(run.id, 'planner', null)!;
      ports.state.files.set(next, new Map(files)
        .set('docs/plans/issue-42/plan.md', validPlanMd).set('docs/plans/issue-42/adr.md', validAdrMd));
      ports.state.branchHeads.set(branch, next);
      leases.get(planner.id)!.state = 'completed';
      store.updateLocalTurn(planner.id, { status: 'completed', resultSha: next });
      await byocPlanning(makeCtx());
      expect(store.scopeHold(run.id)).toMatchObject({ baseSha: fakeBaseMainSha, startSha: dirty, paths: ['src/extra.ts'] });
      expect(ports.state.pulls).toHaveLength(0);
      expect(store.revisions(run.id)).toHaveLength(0);
    });

    it('rejects an incomplete PR listing even after a validated push and watches the corrected revision', async () => {
      const f = makeFixture();
      const id = f.run.id;
      const head = 'a'.repeat(40);
      await byocPlanning(f.makeCtx());
      const row = f.store.activeSession(id, 'planner', null)!;
      f.ports.state.branchHeads.set(byocBranchName(42, id), head);
      f.ports.state.files.set(head, new Map([
        ['README.md', '# repo'], ['docs/plans/issue-42/plan.md', validPlanMd], ['docs/plans/issue-42/adr.md', validAdrMd],
      ]));
      f.leases.get(row.id)!.state = 'completed';
      f.store.updateLocalTurn(row.id, { status: 'completed', resultSha: head });
      vi.spyOn(f.ports.github, 'pullFiles').mockResolvedValueOnce({ complete: false, files: [] });
      await byocPlanning(f.makeCtx());
      expect(f.store.revisions(id)).toHaveLength(0);
      expect(f.store.scopeHold(id)).toMatchObject({ pullNumber: 43, cause: 'PHASE_DIFF_INCOMPLETE' });
      await recheckScope(f.makeCtx().phaseCtx, f.store.scopeHold(id)!);
      expect(f.store.run(id)?.state).toBe('awaiting_approval');
      await byocWatch(f.makeCtx());
      expect(f.store.scopeHold(id)).toBeNull();
      f.ports.state.pulls[0]!.headSha = 'b'.repeat(40);
      await byocWatch(f.makeCtx());
      expect(f.store.run(id)?.attentionCode).toBe('PHASE_SCOPE_INVALID');
    });

    it('does not create a PR when the branch moved after the pushed documents were read', async () => {
      const f = makeFixture();
      await byocPlanning(f.makeCtx());
      const id = f.run.id;
      const row = f.store.activeSession(id, 'planner', null)!;
      const head = 'd'.repeat(40);
      f.ports.state.files.set(head, new Map([
        ['README.md', '# repo'], ['docs/plans/issue-42/plan.md', validPlanMd], ['docs/plans/issue-42/adr.md', validAdrMd],
      ]));
      f.leases.get(row.id)!.state = 'completed';
      f.store.updateLocalTurn(row.id, { status: 'completed', resultSha: head });
      f.ports.state.branchHeads.set(byocBranchName(42, id), 'c'.repeat(40));
      await byocPlanning(f.makeCtx());
      expect(f.store.run(id)?.attentionCode).toBe('PHASE_DIFF_INCOMPLETE');
      expect(f.ports.state.pulls).toHaveLength(0);
      expect(f.store.revisions(id)).toHaveLength(0);
    });
  });

  it('recovers a corrected branch before PR creation without rerunning the lease or accepting a later base', async () => {
    const { store, ports, run, makeCtx, byoc, leases } = makeFixture();
    const branch = byocBranchName(42, run.id);
    await byocPlanning(makeCtx());
    const row = store.activeSession(run.id, 'planner', null)!;
    const docs = new Map([
      ['README.md', '# repo'], ['docs/plans/issue-42/plan.md', validPlanMd], ['docs/plans/issue-42/adr.md', validAdrMd],
    ]);
    const extra = 'docs/plans/issue-42/extra.md';
    const push = (sha: string, files: Map<string, string>) => {
      ports.state.files.set(sha, files);
      ports.state.branchHeads.set(branch, sha);
      ports.state.ancestry.set(sha, new Set([fakeBaseMainSha]));
    };
    const bad = '1'.repeat(40);
    push(bad, new Map(docs).set(extra, 'unapproved'));
    leases.get(row.id)!.state = 'completed';
    store.updateLocalTurn(row.id, { status: 'completed', resultSha: bad });
    await byocPlanning(makeCtx());
    expect(store.revisions(run.id)).toHaveLength(0);
    expect(ports.state.pulls).toHaveLength(0);
    expect(store.activeSession(run.id, 'planner', null)).toBeUndefined();
    const recheck = () => recheckScope(makeCtx().phaseCtx, store.scopeHold(run.id)!);
    ports.state.branchHeads.delete(branch);
    await recheck();
    expect(store.run(run.id)?.state).toBe('needs_attention');
    const next = '2'.repeat(40);
    ports.state.branchHeads.set('main', bad);
    push(next, new Map(docs).set(extra, 'still here'));
    await recheck();
    expect(store.scopeHold(run.id)).toMatchObject({ baseSha: fakeBaseMainSha, paths: [extra] });
    push('3'.repeat(40), new Map(docs).set('docs/plans/issue-42/adr.md', 'incomplete'));
    await recheck();
    expect(store.run(run.id)?.state).toBe('needs_attention');
    const clean = '4'.repeat(40);
    push(clean, docs);
    ports.state.branchHeads.set('main', fakeBaseMainSha);
    vi.spyOn(ports.github, 'branch').mockResolvedValueOnce({ sha: clean }).mockResolvedValueOnce({ sha: next });
    await recheck();
    expect(store.run(run.id)?.attentionCode).toBe('PHASE_DIFF_INCOMPLETE');
    await recheck();
    expect(ports.state.pulls).toHaveLength(0);
    push('5'.repeat(40), new Map(docs).set(extra, 'moved while waiting'));
    await byocPlanning(makeCtx());
    expect(ports.state.pulls).toHaveLength(0);
    expect(store.run(run.id)?.state).toBe('needs_attention');
    push(clean, docs);
    await recheck();
    await byocPlanning(makeCtx());
    expect(ports.state.pulls).toHaveLength(1);
    expect(byoc.enqueueLease).toHaveBeenCalledTimes(1);
    expect(store.scopeHold(run.id)).toBeNull();
    expect(store.run(run.id)).toMatchObject({ state: 'awaiting_approval', pull: { headSha: clean } });
    expect(store.revisions(run.id)).toMatchObject([{ headSha: clean, plan: validPlan, outsideFiles: 0 }]);

    store.decideRevision(run.id, 1, 'request_changes', 'Clarify the scope.');
    store.transition(run.id, ['awaiting_approval'], 'planning', { pendingFeedback: 'Clarify the scope.' });
    await byocPlanning(makeCtx());
    const revision = store.activeSession(run.id, 'planner', null)!;
    expect(store.localTurn(revision.id)).toMatchObject({ passKind: 'planner_revise', baseSha: clean });
    expect(leases.get(revision.id)?.offer.expectedHeadSha).toBe(clean);
    expect(store.localTurn(row.id)?.resultSha).toBe(bad);
  });

  it.each(['refused', 'invalid', 'outside', 'stale', 'redirected'] as const)(
    'revalidates the corrected pre-PR branch on publication (%s)',
    async (mode) => {
      const f = makeFixture();
      const id = f.run.id;
      const branch = byocBranchName(42, id);
      const head = 'a'.repeat(40);
      const tree = new Map([
        ['README.md', '# repo'], ['docs/plans/issue-42/plan.md', validPlanMd], ['docs/plans/issue-42/adr.md', validAdrMd],
      ]);
      f.ports.state.branchHeads.set(branch, head);
      f.ports.state.files.set(head, tree);
      f.store.setScopeHold(id, {
        id: 'correction', pass: 'planner_initial', sessionRowId: null, pieceId: null, attempt: null,
        baseSha: fakeBaseMainSha, startSha: fakeBaseMainSha, observedHeadSha: head,
        branchName: branch, pullNumber: null, cause: 'PHASE_SCOPE_INVALID', paths: [],
      });
      f.store.block(id, 'needs_attention', 'PHASE_SCOPE_INVALID');
      await byocPlanning(f.makeCtx());
      expect(f.byoc.enqueueLease).not.toHaveBeenCalled();
      await recheckScope(f.makeCtx().phaseCtx, f.store.scopeHold(id)!);
      if (mode === 'refused') f.ports.fault('github.createPull', 'refuse', 'ACCESS_DENIED');
      if (mode === 'invalid') tree.delete('docs/plans/issue-42/adr.md');
      if (mode === 'outside') tree.set('src/extra.ts', 'unexpected');
      if (mode === 'stale') vi.spyOn(f.ports.github, 'compareAncestry').mockResolvedValueOnce(null);
      if (mode === 'redirected') {
        const create = f.ports.github.createPull;
        vi.spyOn(f.ports.github, 'createPull').mockImplementationOnce(async (input) => {
          const result = await create(input);
          f.ports.state.pulls[0]!.headRef = 'not-the-run';
          return result;
        });
      }
      await byocPlanning(f.makeCtx());
      expect(f.store.run(id)?.state).toBe('needs_attention');
      expect(f.store.revisions(id)).toHaveLength(0);
      expect(f.store.scopeHold(id)).toMatchObject({ branchName: branch, baseSha: fakeBaseMainSha });
      expect(f.byoc.enqueueLease).not.toHaveBeenCalled();
    },
  );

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

  it.each(['failed', 'timed_out', 'aborted', 'interrupted', 'unreported', 'unchanged'] as const)(
    'checks the observed planner push before allowing a generic retry (%s)', async (outcome) => {
      const f = makeFixture();
      const id = f.run.id;
      const branch = byocBranchName(42, id);
      await byocPlanning(f.makeCtx());
      const row = f.store.activeSession(id, 'planner', null)!;
      const head = 'd'.repeat(40);
      const extra = 'docs/plans/issue-42/extra.md';
      f.ports.state.branchHeads.set(branch, head);
      f.ports.state.files.set(head, new Map([
        ['README.md', '# repo'], ['docs/plans/issue-42/plan.md', validPlanMd], [extra, 'unassigned'],
      ]));
      if (outcome === 'interrupted') f.leases.delete(row.id);
      else {
        const completed = outcome === 'unreported' || outcome === 'unchanged';
        f.leases.get(row.id)!.state = completed ? 'completed' : 'failed';
        f.store.updateLocalTurn(row.id, {
          status: completed ? 'completed' : outcome,
          resultSha: outcome === 'failed' ? head : outcome === 'unchanged' ? fakeBaseMainSha : null,
        });
      }
      await byocPlanning(f.makeCtx());
      expect(f.store.run(id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PHASE_SCOPE_INVALID' });
      expect(f.store.scopeHold(id)).toMatchObject({
        sessionRowId: row.id, branchName: branch, observedHeadSha: head, paths: [extra],
        startSha: fakeBaseMainSha, baseSha: fakeBaseMainSha, pullNumber: null,
      });
      if (outcome === 'interrupted') expect(f.store.localTurn(row.id)?.status).toBe('failed');
      expect(f.store.activeSession(id, 'planner', null)).toBeUndefined();
      await byocPlanning(f.makeCtx());
      expect(f.store.sessions(id)).toHaveLength(1);
      expect(f.store.revisions(id)).toHaveLength(0);
      expect(f.ports.state.pulls).toHaveLength(0);
    },
  );

  it('does not lease a branch dirtied after a failed planner was retired but before Retry planning', async () => {
    const f = makeFixture();
    const id = f.run.id;
    await byocPlanning(f.makeCtx());
    const row = f.store.activeSession(id, 'planner', null)!;
    f.leases.get(row.id)!.state = 'failed';
    f.store.updateLocalTurn(row.id, { status: 'failed' });
    await byocPlanning(f.makeCtx());
    expect(f.store.run(id)?.attentionCode).toBe('PLANNING_FAILED');
    const head = 'e'.repeat(40);
    f.ports.state.branchHeads.set(byocBranchName(42, id), head);
    f.ports.state.files.set(head, new Map([['README.md', '# repo'], ['src/late.ts', 'late']]));
    f.store.transition(id, ['needs_attention'], 'planning', { attentionCode: null });
    await byocPlanning(f.makeCtx());
    expect(f.store.scopeHold(id)).toMatchObject({ baseSha: fakeBaseMainSha, observedHeadSha: head, paths: ['src/late.ts'] });
    expect(f.store.sessions(id)).toHaveLength(1);
  });

  it.each(['existing ref', 'existing ref at the default SHA', 'reported result'] as const)(
    'does not recreate a missing pre-PR branch on retry (%s)', async (source) => {
      const f = makeFixture();
      const id = f.run.id;
      const branch = byocBranchName(42, id);
      const head = source === 'existing ref at the default SHA' ? fakeBaseMainSha : 'e'.repeat(40);
      const pushed = source === 'reported result';
      if (!pushed) f.ports.state.branchHeads.set(branch, head);
      if (head !== fakeBaseMainSha) f.ports.state.files.set(head, new Map([
        ['README.md', '# repo'], ['docs/plans/issue-42/plan.md', validPlanMd], ['docs/plans/issue-42/adr.md', validAdrMd],
      ]));
      await byocPlanning(f.makeCtx());
      const row = f.store.activeSession(id, 'planner', null)!;
      const lease = f.leases.get(row.id)!;
      expect(lease.offer.headMustExist).toBe(!pushed);
      expect(lease.offer.expectedHeadSha).toBe(pushed ? null : head);
      if (pushed) {
        f.ports.state.branchHeads.set(branch, head);
        f.ports.fault('github.createPull', 'refuse', 'ACCESS_DENIED');
      }
      lease.state = pushed ? 'completed' : 'failed';
      lease.resultSha = pushed ? head : null;
      f.store.updateLocalTurn(row.id, { status: lease.state, resultSha: lease.resultSha });
      await byocPlanning(f.makeCtx());
      expect(f.store.run(id)?.attentionCode).toBe('PLANNING_FAILED');
      f.ports.state.branchHeads.delete(branch);
      f.store.transition(id, ['needs_attention'], 'planning', { attentionCode: null });
      await byocPlanning(f.makeCtx());
      expect(f.store.run(id)?.attentionCode).toBe('PHASE_DIFF_INCOMPLETE');
      expect(f.store.scopeHold(id)).toMatchObject({
        sessionRowId: row.id, branchName: branch, baseSha: fakeBaseMainSha, pullNumber: null,
        startSha: pushed ? fakeBaseMainSha : head, observedHeadSha: head,
      });
      expect(f.store.sessions(id)).toHaveLength(1);
      expect(f.leases.size).toBe(1);
      expect(f.ports.state.pulls).toHaveLength(0);
    },
  );

  it.each(['failed', 'completed'] as const)('keeps a no-push retry after the default branch advances (%s)', async (status) => {
    const f = makeFixture();
    const id = f.run.id;
    await byocPlanning(f.makeCtx());
    const first = f.store.activeSession(id, 'planner', null)!;
    f.leases.get(first.id)!.state = 'failed';
    f.store.updateLocalTurn(first.id, { status: 'failed' });
    await byocPlanning(f.makeCtx());
    expect(f.store.run(id)?.attentionCode).toBe('PLANNING_FAILED');

    const next = 'b'.repeat(40);
    f.ports.state.branchHeads.set('main', next);
    f.ports.state.files.set(next, new Map([['README.md', '# repo'], ['src/new.ts', 'new on main']]));
    f.store.transition(id, ['needs_attention'], 'planning', { attentionCode: null });
    await byocPlanning(f.makeCtx());
    const retry = f.store.activeSession(id, 'planner', null)!;
    const lease = f.leases.get(retry.id)!;
    expect(lease.offer.baseSha).toBe(next);
    expect(lease.offer.headMustExist).toBe(false);
    expect(lease.offer.expectedHeadSha).toBeNull();
    expect(f.store.localTurn(retry.id)?.baseSha).toBe(next);
    lease.state = status;
    lease.resultSha = status === 'completed' ? next : null;
    f.store.updateLocalTurn(retry.id, { status, resultSha: lease.resultSha });
    await byocPlanning(f.makeCtx());
    expect(f.store.run(id)?.attentionCode).toBe(status === 'completed' ? 'PLAN_UNCHANGED' : 'PLANNING_FAILED');
    expect(f.store.scopeHold(id)).toBeNull();

    f.store.transition(id, ['needs_attention'], 'planning', { attentionCode: null });
    await byocPlanning(f.makeCtx());
    expect(f.leases.size).toBe(3);
    expect(f.ports.state.pulls).toHaveLength(0);
  });

  it.each(['unreadable', 'missing'] as const)('does not infer a planner result from a %s run branch', async (mode) => {
    const f = makeFixture();
    const id = f.run.id;
    await byocPlanning(f.makeCtx());
    const row = f.store.activeSession(id, 'planner', null)!;
    const head = 'f'.repeat(40);
    if (mode === 'unreadable') f.ports.state.branchHeads.set(byocBranchName(42, id), head);
    f.leases.get(row.id)!.state = 'failed';
    f.store.updateLocalTurn(row.id, { status: 'failed', resultSha: head });
    await byocPlanning(f.makeCtx());
    expect(f.store.run(id)?.attentionCode).toBe('PHASE_DIFF_INCOMPLETE');
    expect(f.store.scopeHold(id)).toMatchObject({ startSha: fakeBaseMainSha, observedHeadSha: head });
    expect(f.store.revisions(id)).toHaveLength(0);
  });

  it('leaves retirement to Stop if it wins while checking a lost lease', async () => {
    const f = makeFixture();
    const id = f.run.id;
    await byocPlanning(f.makeCtx());
    const row = f.store.activeSession(id, 'planner', null)!;
    f.leases.delete(row.id);
    vi.spyOn(f.ports.github, 'branch').mockImplementationOnce(async () => {
      f.store.transition(id, ['planning'], 'stopping');
      return null;
    });
    await byocPlanning(f.makeCtx());
    expect(f.store.run(id)?.state).toBe('stopping');
    expect(f.store.activeSession(id, 'planner', null)?.id).toBe(row.id);
    expect(f.store.localTurn(row.id)?.errorCode).toBeNull();
  });

  it.each(['at completion', 'after retirement'])('leaves an unreported in-scope push for explicit recheck (%s)', async (when) => {
    const f = makeFixture();
    const id = f.run.id;
    await byocPlanning(f.makeCtx());
    const row = f.store.activeSession(id, 'planner', null)!;
    f.leases.get(row.id)!.state = 'completed';
    f.store.updateLocalTurn(row.id, { status: 'completed', resultSha: null });
    if (when === 'after retirement') {
      await byocPlanning(f.makeCtx());
      expect(f.store.run(id)?.attentionCode).toBe('PLAN_UNCHANGED');
      f.store.transition(id, ['needs_attention'], 'planning', { attentionCode: null });
    }
    const head = 'f'.repeat(40);
    f.ports.state.branchHeads.set(byocBranchName(42, id), head);
    f.ports.state.files.set(head, new Map([
      ['README.md', '# repo'], ['docs/plans/issue-42/plan.md', validPlanMd], ['docs/plans/issue-42/adr.md', validAdrMd],
    ]));
    await byocPlanning(f.makeCtx());
    expect(f.store.run(id)?.attentionCode).toBe('PHASE_DIFF_INCOMPLETE');
    expect(f.store.scopeHold(id)).toMatchObject({ sessionRowId: row.id, observedHeadSha: head });
    expect(f.leases.size).toBe(1);
    expect(f.store.revisions(id)).toHaveLength(0);
    await recheckScope(f.makeCtx().phaseCtx, f.store.scopeHold(id)!);
    expect(f.ports.state.pulls).toHaveLength(0);
    await byocPlanning(f.makeCtx());
    expect(f.store.run(id)).toMatchObject({ state: 'awaiting_approval', pull: { headSha: head } });
    expect(f.store.sessions(id)).toHaveLength(1);
  });

  it.each(['missing', 'retargeted', 'moving'] as const)('requires a stable run branch at retry dispatch (%s)', async (mode) => {
    const f = makeFixture();
    f.recordInitialPlanner();
    const id = f.run.id;
    const branch = byocBranchName(42, id);
    const head = '9'.repeat(40);
    f.ports.state.branchHeads.set(branch, head);
    f.ports.state.files.set(head, new Map([['README.md', '# repo']]));
    const pr = await f.ports.github.createPull({ title: f.run.title, body: '', head: branch, base: 'main', draft: true });
    f.store.setPull(id, { number: pr.number, url: pr.url, headSha: head });
    await byocPlanning(f.makeCtx());
    const row = f.store.activeSession(id, 'planner', null)!;
    f.leases.get(row.id)!.state = 'failed';
    f.store.updateLocalTurn(row.id, { status: 'failed' });
    await byocPlanning(f.makeCtx());
    expect(f.store.run(id)?.attentionCode).toBe('PLANNING_FAILED');
    if (mode === 'missing') f.ports.state.branchHeads.delete(branch);
    if (mode === 'retargeted') f.ports.state.pulls[0]!.baseRef = 'other';
    if (mode === 'moving') {
      const read = f.ports.github.branch;
      vi.spyOn(f.ports.github, 'branch').mockImplementation(async (ref) => {
        const value = await read(ref);
        if (ref === branch) f.ports.state.branchHeads.set(branch, 'e'.repeat(40));
        return value;
      });
    }
    f.store.transition(id, ['needs_attention'], 'planning', { attentionCode: null });
    await byocPlanning(f.makeCtx());
    expect(f.store.run(id)?.attentionCode).toBe('PHASE_DIFF_INCOMPLETE');
    expect(f.store.scopeHold(id)).toMatchObject({ branchName: branch, pullNumber: pr.number, startSha: head });
    expect(f.store.sessions(id)).toHaveLength(2);
    expect(f.leases.size).toBe(1);
  });

  it('cannot adopt an existing PR head as the first planning base on a replan', async () => {
    const { store, ports, run, makeCtx, leases } = makeFixture();
    const head = byocBranchName(42, run.id);
    ports.state.branchHeads.set(head, 'a'.repeat(40));
    const pull = await ports.github.createPull({ title: run.title, body: 'Closes #42', head, base: 'main', draft: true });
    store.setPull(run.id, pull);
    await byocPlanning(makeCtx());
    expect(store.scopeHold(run.id)).toMatchObject({ cause: 'PHASE_DIFF_INCOMPLETE', baseSha: null });
    expect(leases.size).toBe(0);
  });

  it('enqueues planner_revise when pendingFeedback is set on an existing PR', async () => {
    const { store, ports, byoc, run, makeCtx, recordInitialPlanner } = makeFixture();
    recordInitialPlanner();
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
    expect(f5.store.run(f5.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PHASE_DIFF_INCOMPLETE' });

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
    f6.store.transition(f6.run.id, ['needs_attention'], 'planning', { attentionCode: null });
    await byocPlanning(f6.makeCtx());
    const retry = f6.store.activeSession(f6.run.id, 'planner', null)!;
    expect(f6.leases.get(retry.id)?.offer.expectedHeadSha).toBe(sha6);

    // 7. Replan on existing PR + completing revision 2 without creating a new PR
    const f7 = makeFixture();
    f7.recordInitialPlanner();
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
    f5.recordInitialPlanner();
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
