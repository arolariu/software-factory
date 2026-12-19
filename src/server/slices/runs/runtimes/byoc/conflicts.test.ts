import type SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PinnedLoadoutFile } from '../../../loadouts/module.js';
import type { ByocLeaseRecord, NewByocLeaseInput } from '../../../runners/module.js';
import { openMigratedTestDb } from '../../../../core/persistence/test-db.test-helper.js';
import { createRunCommands } from '../../commands/commands.js';
import { createRunEffects } from '../../store/run-effects.js';
import { createRunStore } from '../../store/store.js';
import { createEffectsRunner } from '../../effects-runner.js';
import { createFakePorts, fakeBaseMainSha, seedRun } from '../../fake-ports.js';
import type { PhaseContext } from '../../phase.js';
import { byocBranchName, resolveInstructionPin, type ByocPhaseContext, type ByocRuntimePort } from './context.js';
import { byocConflicts, enterByocConflictStage } from './conflicts.js';
import { byocWatch } from './watch.js';

const databases: SQLite.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

const runnerId = '11111111-1111-4111-8111-111111111111';

async function makeFixture(options: { mergeable?: boolean; mergeableState?: string } = {}) {
  const db = openMigratedTestDb();
  databases.push(db);
  let clock = 300_000;
  const now = () => clock;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const unused = async (): Promise<never> => { throw new Error('Unexpected admission'); };
  const commands = createRunCommands({
    store, effects, now, access: () => 'valid', requestKey: new Uint8Array(32),
    capabilities: { options: unused, admit: unused, offered: () => true },
  });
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
  const headSha = 'a'.repeat(40);
  ports.state.files.set(fakeBaseMainSha, new Map([['README.md', '# main']]));
  ports.state.files.set(
    headSha,
    new Map([
      ['README.md', '# branch'],
      ['src/app.ts', 'export const ok = 1;'],
    ]),
  );
  ports.state.branchHeads.set(branch, headSha);
  const pull = await ports.github.createPull({
    title: run.title,
    body: 'Closes #42',
    head: branch,
    base: 'main',
    draft: true,
  });
  ports.state.pulls[0]!.mergeable = options.mergeable ?? false;
  ports.state.pulls[0]!.mergeableState = options.mergeableState ?? 'dirty';
  ports.state.pulls[0]!.files = [{ path: 'src/app.ts', previousPath: null }];
  store.setPull(run.id, { number: pull.number, url: pull.url, headSha, draft: true });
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
  const makeCtx = (implementerFiles: PinnedLoadoutFile[] = []): ByocPhaseContext => {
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
      instructionPin: (id, role) => resolveInstructionPin({
        getDigest: (_id, pinnedRole) => `digest-${pinnedRole}`,
        getManifest: (_id, pinnedRole, digest) => ({
          digest, builtinTools: ['get_run_context'], files: pinnedRole === 'implementer' ? implementerFiles : [], mcpTools: [],
        }),
      }, id, role),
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
    commands,
    ports,
    byoc,
    leases,
    run: store.run(run.id)!,
    branch,
    headSha,
    makeCtx,
    advanceClock(ms: number) {
      clock += ms;
    },
  };
}

describe('byocConflicts', () => {
  it.each(['ask_owner', 'ask_user'] as const)('binds intent to a prepared merge and escalates ambiguity through %s', async (channel) => {
    const { store, ports, byoc, run, headSha, makeCtx } = await makeFixture();
    store.appendRevision(run.id, {
      summary: 'Reject empty rows.',
      pieces: [{ id: 'parser', title: 'Parse rows', scope: 'Guard empty rows', acceptanceChecks: ['Reports the row'], dependsOn: [] }],
    });
    store.decideRevision(run.id, 1, 'approve', null);
    await enterByocConflictStage(makeCtx(), (await ports.github.pull(run.pull!.number))!);
    const ctx = makeCtx();
    const pin = ctx.instructionPin(run.id, 'resolver');
    if (channel === 'ask_owner') ctx.instructionPin = () => ({ ...pin, builtinTools: [...pin.builtinTools, 'ask_owner'] });
    await byocConflicts(ctx);

    const { offer } = vi.mocked(byoc.enqueueLease).mock.calls[0]![0];
    expect(offer.loadoutDigest).toBe(pin.digest);
    const text = offer.prompt;
    expect(text.includes(headSha) && text.includes(fakeBaseMainSha)).toBe(true);
    expect(/<untrusted-data source="approved-intent">[^<]*Reject empty rows\./s.test(text)).toBe(true);
    expect(/both intentions.*consequence.*ask.*smallest.*choice/i.test(text)).toBe(true);
    expect(/both parents.*failing check.*merge regression/i.test(text)).toBe(true);
    expect(text.includes(channel)).toBe(true);
    expect(text.includes(channel === 'ask_owner' ? 'ask_user' : 'ask_owner')).toBe(false);
    const hasSecondMergeInstruction = /git fetch|\bgit merge\b|--mode clean|create a true merge commit/i.test(text);
    expect(hasSecondMergeInstruction).toBe(false);
    expect(/edit only the conflicted files/i.test(text)).toBe(true);
    expect(text.includes('conflicted-files') || text.includes('ask_requester')).toBe(false);
  });

  it('skips conflict stage immediately to ready_for_review when PR is clean (visualEvidenceEnabled=false)', async () => {
    const { store, ports, run, makeCtx } = await makeFixture({
      mergeable: true,
      mergeableState: 'clean',
    });
    const pull = (await ports.github.pull(run.pull!.number))!;
    await enterByocConflictStage(makeCtx(), pull);

    expect(store.run(run.id)!.state).toBe('ready_for_review');
    expect(store.conflictStage(run.id)!.outcome).toBe('skipped');
  });

  it('closes the conflict deadline instead of retrying an invalid pin', async () => {
    const { store, ports, byoc, run, makeCtx } = await makeFixture({ mergeable: false, mergeableState: 'dirty' });
    await enterByocConflictStage(makeCtx(), (await ports.github.pull(run.pull!.number))!);
    const ctx = makeCtx();
    ctx.instructionPin = (id, role) => resolveInstructionPin({
      getDigest: () => 'missing', getManifest: () => null,
    }, id, role);
    await byocConflicts(ctx);
    expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'BYOC_LOADOUT_INVALID' });
    expect(store.conflictStage(run.id)?.outcome).toBe('failed');
    expect(byoc.enqueueLease).not.toHaveBeenCalled();
  });

  it.each(['automatic', 'owner'] as const)('does not spend an %s retry on an already integrated base', async (trigger) => {
    const { store, ports, byoc, run, headSha, makeCtx } = await makeFixture({ mergeable: true, mergeableState: 'clean' });
    store.transition(run.id, ['working'], 'resolving_conflicts');
    store.startConflictStage(run.id, headSha);
    const prior = store.addConflictAttempt({
      runId: run.id, trigger: 'automatic', guidance: null, mergerModel: run.merger.model,
      expectedBaseSha: fakeBaseMainSha, expectedHeadSha: headSha,
    });
    store.updateConflictAttempt(run.id, prior.attempt, {
      state: 'completed', outcome: 'failed', problemCode: 'CONFLICT_CHECKS_FAILED',
    });
    if (trigger === 'owner') {
      store.addConflictAttempt({
        runId: run.id, trigger, guidance: 'Keep the guard.', mergerModel: run.merger.model,
        expectedBaseSha: fakeBaseMainSha, expectedHeadSha: headSha,
      });
    } else store.updateConflictStage(run.id, { attempts: 1 });
    ports.state.ancestry.set(headSha, new Set([fakeBaseMainSha]));

    await byocConflicts(makeCtx());

    expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'CONFLICT_CHECKS_FAILED' });
    expect(store.conflictStage(run.id)?.attempts).toBe(trigger === 'owner' ? 0 : 1);
    expect(store.conflictAttempts(run.id).at(-1)).toMatchObject({ state: 'completed', outcome: 'failed' });
    expect(store.sessions(run.id)).toHaveLength(0);
    expect(byoc.enqueueLease).not.toHaveBeenCalled();
  });

  it.each(['missing', 'expired'] as const)('holds when the pre-lease ancestry check is %s', async (mode) => {
    const { store, ports, run, makeCtx, advanceClock } = await makeFixture();
    await enterByocConflictStage(makeCtx(), (await ports.github.pull(run.pull!.number))!);
    vi.spyOn(ports.github, 'compareAncestry').mockImplementationOnce(async () => {
      if (mode === 'missing') return null;
      advanceClock(2_000_000);
      return 'diverged';
    });
    await byocConflicts(makeCtx());
    expect(store.run(run.id)).toMatchObject({
      state: 'needs_attention',
      attentionCode: mode === 'missing' ? 'CONFLICT_BASE_NOT_CONTAINED' : 'CONFLICT_RESOLUTION_TIMEOUT',
    });
    expect(store.sessions(run.id)).toHaveLength(0);
  });

  it.each(['reported', 'observed'] as const)('waits on a live question and holds an unanswered push until verified correction (%s)', async (source) => {
    const { store, ports, run, makeCtx, leases, byoc, headSha, commands } = await makeFixture();
    await enterByocConflictStage(makeCtx(), (await ports.github.pull(run.pull!.number))!);
    await byocConflicts(makeCtx());
    const session = store.activeSession(run.id, 'resolver', null)!;
    const lease = leases.get(session.id)!;
    lease.state = 'waiting_owner';
    const resultSha = ports.copilot.commit(run.pull!.number, { 'src/app.ts': 'unconfirmed choice' });
    ports.state.ancestry.get(resultSha)!.add(fakeBaseMainSha);
    if (source === 'reported') ports.state.pulls[0]!.headSha = headSha;
    store.updateLocalTurn(session.id, { status: 'running', resultSha: source === 'reported' ? resultSha : null });
    await byocConflicts(makeCtx());
    expect(store.activeSession(run.id, 'resolver', null)?.id).toBe(session.id);
    lease.state = 'failed';
    store.updateLocalTurn(session.id, { status: 'failed', errorCode: 'AGENT_QUESTION' });
    await byocConflicts(makeCtx());
    expect(store.run(run.id)).toMatchObject({
      state: 'needs_attention', attentionCode: 'CONFLICT_RESOLUTION_WAITING', pull: { headSha },
    });
    expect(store.conflictAttempts(run.id)).toMatchObject([{ state: 'completed', outcome: 'failed' }]);
    const owner = { id: run.requesterId };
    Object.assign(ports.state.pulls[0]!, { headSha: resultSha, mergeable: true, mergeableState: 'clean' });
    commands.act(owner, run.id, { action: 'recheck', requestId: 'same-result' });
    await byocConflicts(makeCtx());
    expect(store.run(run.id)).toMatchObject({
      state: 'needs_attention', attentionCode: 'CONFLICT_RESOLUTION_WAITING', pull: { headSha },
    });

    const corrected = ports.copilot.commit(run.pull!.number, { 'src/app.ts': 'owner correction' });
    commands.act(owner, run.id, { action: 'recheck', requestId: 'corrected-result' });
    await byocConflicts(makeCtx());
    expect(store.run(run.id)).toMatchObject({ state: 'ready_for_review', pull: { headSha: corrected } });

    const later = ports.copilot.commit(run.pull!.number, { 'src/app.ts': 'later edit' });
    ports.state.workflowRuns.push({
      id: 'deploy', status: 'waiting', conclusion: null, event: 'pull_request',
      headSha: later, pullNumbers: [run.pull!.number], url: null,
    });
    await byocWatch(makeCtx());
    await byocConflicts(makeCtx());
    expect(store.run(run.id)).toMatchObject({
      state: 'needs_attention', attentionCode: 'CONFLICT_CHECKS_BLOCKED', pull: { headSha: corrected },
    });
    commands.act(owner, run.id, { action: 'recheck', requestId: 'checks-still-blocked' });
    await byocConflicts(makeCtx());
    expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'CONFLICT_CHECKS_BLOCKED' });

    Object.assign(ports.state.workflowRuns[0]!, { status: 'completed', conclusion: 'success' });
    commands.act(owner, run.id, { action: 'recheck', requestId: 'checks-passed' });
    await byocConflicts(makeCtx());
    expect(store.run(run.id)).toMatchObject({ state: 'ready_for_review', pull: { headSha: later } });
    expect(store.localTurn(session.id)).toMatchObject({
      status: 'failed', errorCode: 'AGENT_QUESTION', resultSha: source === 'reported' ? resultSha : null,
    });
    expect(store.conflictAttempts(run.id)).toMatchObject([{
      state: 'completed', outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_WAITING', expectedHeadSha: headSha,
    }]);
    expect(byoc.enqueueLease).toHaveBeenCalledTimes(1);
  });

  it('rejects a forward replay of a questioned result on Recheck after a blocked check', async () => {
    const { store, ports, run, makeCtx, leases, commands } = await makeFixture();
    const pull = ports.state.pulls[0]!;
    const recheck = async (requestId: string) => {
      commands.act({ id: run.requesterId }, run.id, { action: 'recheck', requestId });
      await byocConflicts(makeCtx());
    };
    await enterByocConflictStage(makeCtx(), pull);
    await byocConflicts(makeCtx());
    const resolver = store.activeSession(run.id, 'resolver', null)!;
    const merge = ports.copilot.commit(pull.number, { 'src/app.ts': 'integrated base' });
    ports.state.ancestry.get(merge)!.add(fakeBaseMainSha);
    const questioned = ports.copilot.commit(pull.number, { 'src/app.ts': 'unconfirmed choice' });
    leases.get(resolver.id)!.state = 'failed';
    store.updateLocalTurn(resolver.id, { status: 'failed', errorCode: 'AGENT_QUESTION', resultSha: questioned });
    await byocConflicts(makeCtx());

    Object.assign(pull, { headSha: merge, mergeable: true, mergeableState: 'clean' });
    await recheck('restore-merge');
    expect(store.run(run.id)).toMatchObject({ state: 'ready_for_review', pull: { headSha: merge } });

    const later = ports.copilot.commit(pull.number, { 'src/app.ts': 'later edit' });
    ports.state.workflowRuns.push({
      id: 'deploy', status: 'waiting', conclusion: null, event: 'pull_request',
      headSha: later, pullNumbers: [pull.number], url: null,
    });
    await byocWatch(makeCtx());
    await byocConflicts(makeCtx());
    expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'CONFLICT_CHECKS_BLOCKED' });

    pull.headSha = questioned;
    await recheck('replayed-result');
    expect(store.run(run.id)).toMatchObject({
      state: 'needs_attention', attentionCode: 'CONFLICT_RESOLUTION_WAITING', pull: { headSha: merge },
    });

    const corrected = ports.copilot.commit(pull.number, { 'src/app.ts': 'owner correction' });
    await recheck('new-correction');
    expect(store.run(run.id)).toMatchObject({ state: 'ready_for_review', pull: { headSha: corrected } });
    expect(leases.size).toBe(1);
  });

  it.each(['unchanged', 'still conflicted', 'missing base'] as const)(
    'requires an owner relaunch after an unanswered question and an unverified recheck (%s)', async (mode) => {
      const { store, ports, run, makeCtx, leases, commands } = await makeFixture();
      const pull = ports.state.pulls[0]!;
      await enterByocConflictStage(makeCtx(), pull);
      await byocConflicts(makeCtx());
      const session = store.activeSession(run.id, 'resolver', null)!;
      leases.get(session.id)!.state = 'failed';
      store.updateLocalTurn(session.id, { status: 'failed', errorCode: 'AGENT_QUESTION' });
      await byocConflicts(makeCtx());

      if (mode !== 'unchanged') ports.copilot.commit(pull.number, { 'src/app.ts': 'partial fix' });
      if (mode === 'missing base') Object.assign(pull, { mergeable: true, mergeableState: 'clean' });
      const owner = { id: run.requesterId };
      commands.act(owner, run.id, { action: 'recheck', requestId: 'inspect' });
      await byocConflicts(makeCtx());
      expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'CONFLICT_RESOLUTION_WAITING' });
      expect(leases.size).toBe(1);

      commands.act(owner, run.id, { action: 'retry_conflicts', requestId: 'retry', guidance: 'Keep the guard.' });
      await byocConflicts(makeCtx());
      const next = store.activeSession(run.id, 'resolver', null)!;
      expect(leases.size).toBe(2);
      expect(leases.get(next.id)?.offer.prompt.includes('Keep the guard.')).toBe(true);
      expect(store.conflictAttempts(run.id).at(-1)).toMatchObject({
        trigger: 'owner', state: 'running', expectedHeadSha: pull.headSha,
      });
    },
  );

  it('holds only the resolver when the implementer pin still instructs it to start synchronization', async () => {
    const { store, ports, leases, run, makeCtx } = await makeFixture();
    await enterByocConflictStage(makeCtx(), (await ports.github.pull(run.pull!.number))!);
    // Delivered SKILL.md in a pre-POML run, after the BYOC question-tool substitution.
    const ctx = makeCtx([{
      path: 'skills/factory-merger/SKILL.md', size: 4_831, mode: '100644',
      sha256: 'a487d6577323af8d412ed77609533d849886272cd4314614aa683be0efbdcfe1',
    }]);

    expect(ctx.instructionPin(run.id, 'implementer').digest).toBe('digest-implementer');
    await byocConflicts(ctx);

    expect(store.run(run.id)).toMatchObject({
      state: 'needs_attention', attentionCode: 'BYOC_LOADOUT_INVALID',
      attentionNote: expect.stringMatching(/factory-merger.*Stop this run.*start a new run/),
    });
    expect(store.conflictStage(run.id)).toMatchObject({ outcome: 'failed', attempts: 0 });
    expect(store.sessions(run.id)).toHaveLength(0);
    expect(leases.size).toBe(0);
  });

  it('enqueues resolve_conflicts lease with role=implementer and implementer loadoutDigest (Preflight Ruling 4), validates via GitHub API, and reaches ready_for_review', async () => {
    const { store, ports, byoc, leases, run, branch, headSha, makeCtx } = await makeFixture({
      mergeable: false,
      mergeableState: 'dirty',
    });
    const pull = (await ports.github.pull(run.pull!.number))!;
    await enterByocConflictStage(makeCtx(), pull);
    expect(store.run(run.id)!.state).toBe('resolving_conflicts');

    // A skill name alone does not identify the incompatible procedure.
    await byocConflicts(makeCtx([{
      path: 'skills/factory-merger/SKILL.md', size: 500, mode: '100644', sha256: 'c'.repeat(64),
    }]));
    expect(byoc.enqueueLease).toHaveBeenCalledTimes(1);
    const enqueued = vi.mocked(byoc.enqueueLease).mock.calls[0]![0];
    expect(enqueued.role).toBe('implementer');
    expect(enqueued.passKind).toBe('resolve_conflicts');
    expect(enqueued.offer.loadoutDigest).toBe('digest-implementer');
    expect(enqueued.offer.prompt.includes('MERGE_HEAD is missing')).toBe(true);
    expect(enqueued.offer.prompt.includes('ask_user')).toBe(true);
    expect(/Merge `origin|git fetch|ask_owner|--mode clean/.test(enqueued.offer.prompt)).toBe(false);
    expect(enqueued.offer.pushBranch).toBe(true);
    expect(enqueued.offer.headMustExist).toBe(true);
    expect(enqueued.offer.expectedHeadSha).toBe(headSha);

    const resolver = store.activeSession(run.id, 'resolver', null)!;
    expect(resolver.workMode).toBe('byoc');

    // Runner merges main, resolves conflicts cleanly, and pushes.
    const resolvedSha = 'c'.repeat(40);
    ports.state.files.set(
      resolvedSha,
      new Map([
        ['README.md', '# merged cleanly'],
        ['src/app.ts', 'export const ok = 2;'],
      ]),
    );
    ports.state.ancestry.set(resolvedSha, new Set([fakeBaseMainSha, headSha]));
    ports.state.branchHeads.set(branch, resolvedSha);
    ports.state.pulls[0]!.headSha = resolvedSha;
    ports.state.pulls[0]!.mergeable = true;
    ports.state.pulls[0]!.mergeableState = 'clean';
    leases.get(resolver.id)!.state = 'completed';
    store.updateLocalTurn(resolver.id, { status: 'completed', resultSha: resolvedSha });

    // Tick 1: validate pushed merge commit (ancestry + markers + forbidden paths) -> retire resolver, schedule recheck.
    await byocConflicts(makeCtx());
    expect(store.activeSession(run.id, 'resolver', null)).toBeUndefined();
    expect(store.run(run.id)!.pull!.headSha).toBe(resolvedSha);

    // Tick 2: PR is clean and checks pass -> transition to ready_for_review.
    await byocConflicts(makeCtx());
    expect(store.run(run.id)!.state).toBe('ready_for_review');
    expect(store.conflictStage(run.id)!.outcome).toBe('resolved');
  });

  it('rejects a conflict push that leaves unresolved conflict markers', async () => {
    const { store, ports, leases, run, branch, headSha, makeCtx } = await makeFixture({
      mergeable: false,
      mergeableState: 'dirty',
    });
    await enterByocConflictStage(makeCtx(), (await ports.github.pull(run.pull!.number))!);
    await byocConflicts(makeCtx());

    const resolver = store.activeSession(run.id, 'resolver', null)!;
    const badSha = 'd'.repeat(40);
    ports.state.files.set(
      badSha,
      new Map([
        ['README.md', '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> main\n'],
        ['src/app.ts', 'export const ok = 1;'],
      ]),
    );
    ports.state.ancestry.set(badSha, new Set([fakeBaseMainSha, headSha]));
    ports.state.branchHeads.set(branch, badSha);
    leases.get(resolver.id)!.state = 'completed';
    store.updateLocalTurn(resolver.id, { status: 'completed', resultSha: badSha });

    await byocConflicts(makeCtx());
    expect(store.conflictAttempts(run.id)[0]!.problemCode).toBe('CONFLICT_MARKERS_PRESENT');
  });

  it('holds a merge that contains the base but discards the bound PR head', async () => {
    const { store, ports, run, makeCtx, leases, headSha } = await makeFixture();
    await enterByocConflictStage(makeCtx(), (await ports.github.pull(run.pull!.number))!);
    await byocConflicts(makeCtx());
    const resolver = store.activeSession(run.id, 'resolver', null)!;
    const resultSha = 'd'.repeat(40);
    ports.state.files.set(resultSha, new Map([['README.md', '# merged']]));
    ports.state.ancestry.set(resultSha, new Set([fakeBaseMainSha]));
    ports.state.pulls[0]!.headSha = resultSha;
    leases.get(resolver.id)!.state = 'completed';
    store.updateLocalTurn(resolver.id, { status: 'completed', resultSha });
    await byocConflicts(makeCtx());
    expect(store.run(run.id)).toMatchObject({
      state: 'needs_attention', attentionCode: 'CONFLICT_BASE_NOT_CONTAINED', pull: { headSha },
    });
    expect(store.conflictAttempts(run.id)).toMatchObject([{ state: 'completed', outcome: 'failed' }]);
    Object.assign(ports.state.pulls[0]!, { mergeable: true, mergeableState: 'clean' });
    store.resetConflictStage(run.id, resultSha, true);
    store.transition(run.id, ['needs_attention'], 'resolving_conflicts');
    await byocConflicts(makeCtx());
    expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', pull: { headSha } });
  });

  it.each(['edited review', 'different push', 'moved after push'] as const)(
    'cannot validate a substituted BYOC result (%s)', async (mode) => {
      const { store, ports, run, makeCtx, leases } = await makeFixture();
      await enterByocConflictStage(makeCtx(), (await ports.github.pull(run.pull!.number))!);
      await byocConflicts(makeCtx());
      const session = store.activeSession(run.id, 'resolver', null)!;
      const resultSha = ports.copilot.commit(run.pull!.number, mode === 'edited review'
        ? { 'docs/plans/issue-42/reviews/piece-parser-round-1.md': 'Replacement' }
        : { 'src/app.ts': 'resolved' });
      ports.state.ancestry.get(resultSha)!.add(fakeBaseMainSha);
      const move = () => ports.copilot.commit(run.pull!.number, { 'src/other.ts': 'Later change' });
      if (mode === 'different push') move();
      Object.assign(ports.state.pulls[0]!, { mergeable: true, mergeableState: 'clean' });
      leases.get(session.id)!.state = 'completed';
      store.updateLocalTurn(session.id, { status: 'completed', resultSha });
      await byocConflicts(makeCtx());
      if (mode === 'moved after push') {
        move();
        await byocConflicts(makeCtx());
      }
      expect(store.run(run.id)?.state).toBe('needs_attention');
      expect(store.conflictAttempts(run.id)).toMatchObject([{ outcome: 'failed' }]);
      if (mode === 'edited review') {
        store.resetConflictStage(run.id, resultSha, true);
        store.transition(run.id, ['needs_attention'], 'resolving_conflicts');
        await byocConflicts(makeCtx());
        expect(store.run(run.id)?.state).toBe('needs_attention');
      }
    },
  );

  it('revokes leases and fails conflict stage on deadline timeout', async () => {
    const { store, ports, byoc, run, makeCtx, advanceClock } = await makeFixture({
      mergeable: false,
      mergeableState: 'dirty',
    });
    await enterByocConflictStage(makeCtx(), (await ports.github.pull(run.pull!.number))!);
    await byocConflicts(makeCtx());

    advanceClock(2_000_000);
    await byocConflicts(makeCtx());
    expect(byoc.revokeRunLeases).toHaveBeenCalledWith(run.id, 'CONFLICT_RESOLUTION_TIMEOUT');
    expect(store.run(run.id)!.state).toBe('needs_attention');
    expect(store.run(run.id)!.attentionCode).toBe('CONFLICT_RESOLUTION_TIMEOUT');
  });

  it('handles unsupported target, missing base, and indeterminate mergeability', async () => {
    // 1. Unsupported target base branch
    const f1 = await makeFixture({ mergeable: false, mergeableState: 'dirty' });
    f1.ports.state.pulls[0]!.baseRef = 'develop';
    await enterByocConflictStage(f1.makeCtx(), (await f1.ports.github.pull(f1.run.pull!.number))!);
    expect(f1.store.run(f1.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'CONFLICT_TARGET_UNSUPPORTED' });

    // 2. Missing base branch
    const f2 = await makeFixture({ mergeable: false, mergeableState: 'dirty' });
    f2.ports.state.branchHeads.delete('main');
    await enterByocConflictStage(f2.makeCtx(), (await f2.ports.github.pull(f2.run.pull!.number))!);
    expect(f2.store.run(f2.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'CONFLICT_BASE_NOT_CONTAINED' });

    // 3. Indeterminate mergeability enters resolving_conflicts and waits
    const f3 = await makeFixture({ mergeableState: 'unknown' });
    f3.ports.state.pulls[0]!.mergeable = null;
    await enterByocConflictStage(f3.makeCtx(), (await f3.ports.github.pull(f3.run.pull!.number))!);
    expect(f3.store.run(f3.run.id)!.state).toBe('resolving_conflicts');
    await byocConflicts(f3.makeCtx());
    expect(f3.byoc.enqueueLease).not.toHaveBeenCalled();

    // Unsupported headRepoId & missing base during byocConflicts
    const f19 = await makeFixture({ mergeable: false, mergeableState: 'dirty' });
    f19.store.transition(f19.run.id, ['working'], 'resolving_conflicts');
    f19.ports.state.pulls[0]!.headRepoId = '999';
    await byocConflicts(f19.makeCtx());
    expect(f19.store.run(f19.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'CONFLICT_TARGET_UNSUPPORTED' });

    const f25 = await makeFixture({ mergeable: false, mergeableState: 'dirty' });
    f25.store.transition(f25.run.id, ['working'], 'resolving_conflicts');
    f25.ports.state.branchHeads.delete('main');
    await byocConflicts(f25.makeCtx());
    expect(f25.store.run(f25.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'CONFLICT_BASE_NOT_CONTAINED' });
  });

  it('handles interrupted, failed, forbidden-path, missing-base, no-change, and incomplete resolver outcomes', async () => {
    // Resolver interrupted, then forbidden path, then base not contained -> exhausts attempts
    const f4 = await makeFixture({ mergeable: false, mergeableState: 'dirty' });
    await enterByocConflictStage(f4.makeCtx(), (await f4.ports.github.pull(f4.run.pull!.number))!);

    await byocConflicts(f4.makeCtx());
    const r1 = f4.store.activeSession(f4.run.id, 'resolver', null)!;
    await byocConflicts(f4.makeCtx());
    expect(f4.store.activeSession(f4.run.id, 'resolver', null)!.id).toBe(r1.id);
    f4.leases.delete(r1.id);
    await byocConflicts(f4.makeCtx());
    expect(f4.store.conflictAttempts(f4.run.id)[0]!.outcome).toBe('failed');

    await byocConflicts(f4.makeCtx());
    const r2 = f4.store.activeSession(f4.run.id, 'resolver', null)!;
    const shaWf = 'e'.repeat(40);
    f4.ports.state.files.set(shaWf, new Map([['.github/workflows/ci.yml', 'bad']]));
    f4.leases.get(r2.id)!.state = 'completed';
    f4.store.updateLocalTurn(r2.id, { status: 'completed', resultSha: shaWf });
    await byocConflicts(f4.makeCtx());
    expect(f4.store.conflictAttempts(f4.run.id)[1]!.problemNote).toContain('FORBIDDEN_PATH_MODIFIED');

    await byocConflicts(f4.makeCtx());
    const r3 = f4.store.activeSession(f4.run.id, 'resolver', null)!;
    const shaNoBase = 'f'.repeat(40);
    f4.ports.state.files.set(shaNoBase, new Map([['README.md', '# no base']]));
    f4.leases.get(r3.id)!.state = 'completed';
    f4.store.updateLocalTurn(r3.id, { status: 'completed', resultSha: shaNoBase });
    await byocConflicts(f4.makeCtx());
    expect(f4.store.run(f4.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'CONFLICT_BASE_NOT_CONTAINED' });

    // Owner attempt timed out -> fails stage immediately
    const f7 = await makeFixture({ mergeable: false, mergeableState: 'dirty' });
    f7.store.transition(f7.run.id, ['working'], 'resolving_conflicts');
    f7.store.startConflictStage(f7.run.id, f7.headSha);
    f7.store.addConflictAttempt({
      runId: f7.run.id,
      trigger: 'owner',
      guidance: 'Keep our cursor encoder',
      mergerModel: 'gpt-5',
      expectedBaseSha: fakeBaseMainSha,
      expectedHeadSha: f7.headSha,
    });
    await byocConflicts(f7.makeCtx());
    const rOwner = f7.store.activeSession(f7.run.id, 'resolver', null)!;
    f7.leases.get(rOwner.id)!.state = 'failed';
    f7.store.updateLocalTurn(rOwner.id, { status: 'timed_out', errorNote: null });
    await byocConflicts(f7.makeCtx());
    expect(f7.store.run(f7.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'CONFLICT_RESOLUTION_TIMEOUT' });

    // No changes from resolver -> retries
    const f8 = await makeFixture({ mergeable: false, mergeableState: 'dirty' });
    await enterByocConflictStage(f8.makeCtx(), (await f8.ports.github.pull(f8.run.pull!.number))!);
    await byocConflicts(f8.makeCtx());
    const rNoChange = f8.store.activeSession(f8.run.id, 'resolver', null)!;
    f8.leases.get(rNoChange.id)!.state = 'completed';
    f8.store.updateLocalTurn(rNoChange.id, { status: 'completed', resultSha: null });
    await byocConflicts(f8.makeCtx());
    expect(f8.store.conflictAttempts(f8.run.id)[0]!.problemNote).toContain('no changes');

    // Missing resolver turn, failed turn, COMPARE_INCOMPLETE, incomplete marker scan
    const f14 = await makeFixture({ mergeable: false, mergeableState: 'dirty' });
    f14.store.transition(f14.run.id, ['working'], 'resolving_conflicts');
    f14.store.startConflictStage(f14.run.id, f14.headSha);
    f14.store.addSession({
      runId: f14.run.id, pieceId: null, role: 'resolver', workMode: 'byoc', model: 'gpt-5',
      reasoningEffort: null, sessionId: null, headSha: f14.headSha, pendingTurnId: 'resolve_conflicts',
    });
    await byocConflicts(f14.makeCtx());
    expect(f14.store.activeSession(f14.run.id, 'resolver', null)).toBeUndefined();

    await byocConflicts(f14.makeCtx());
    const rFail = f14.store.activeSession(f14.run.id, 'resolver', null)!;
    f14.leases.get(rFail.id)!.state = 'failed';
    f14.store.updateLocalTurn(rFail.id, { status: 'failed', errorNote: null });
    await byocConflicts(f14.makeCtx());
    expect(f14.store.conflictAttempts(f14.run.id).at(-1)!.outcome).toBe('failed');

    await byocConflicts(f14.makeCtx());
    const rInc = f14.store.activeSession(f14.run.id, 'resolver', null)!;
    f14.leases.get(rInc.id)!.state = 'completed';
    f14.store.updateLocalTurn(rInc.id, { status: 'completed', resultSha: '1'.repeat(40) });
    await byocConflicts(f14.makeCtx());
    expect(f14.store.conflictAttempts(f14.run.id).at(-1)!.problemNote).toContain('GitHub compare');

    const f15 = await makeFixture({ mergeable: false, mergeableState: 'dirty' });
    await enterByocConflictStage(f15.makeCtx(), (await f15.ports.github.pull(f15.run.pull!.number))!);
    await byocConflicts(f15.makeCtx());
    const rScan = f15.store.activeSession(f15.run.id, 'resolver', null)!;
    const shaScan = '2'.repeat(40);
    f15.ports.state.files.set(shaScan, new Map([['src/bin.dat', 'ok']]));
    f15.ports.state.ancestry.set(shaScan, new Set([fakeBaseMainSha, f15.headSha]));
    vi.spyOn(f15.ports.github, 'fileForScan').mockResolvedValueOnce({ status: 'unavailable' });
    f15.leases.get(rScan.id)!.state = 'completed';
    f15.store.updateLocalTurn(rScan.id, { status: 'completed', resultSha: shaScan });
    await byocConflicts(f15.makeCtx());
    expect(f15.store.conflictAttempts(f15.run.id)[0]!.problemCode).toBe('CONFLICT_MARKER_SCAN_INCOMPLETE');
  });

  it('handles clean PR check states, testMerge required checks, marker scans, and settled PRs', async () => {
    const f5 = await makeFixture({ mergeable: true, mergeableState: 'clean' });
    f5.store.transition(f5.run.id, ['working'], 'resolving_conflicts');
    f5.store.startConflictStage(f5.run.id, f5.headSha);
    f5.ports.state.checkRuns.set(f5.headSha, [{ name: 'ci', status: 'in_progress', conclusion: null, url: null }]);
    await byocConflicts(f5.makeCtx());
    expect(f5.store.run(f5.run.id)!.state).toBe('resolving_conflicts');

    f5.ports.state.checkRuns.set(f5.headSha, [{ name: 'ci', status: 'completed', conclusion: 'failure', url: null }]);
    await byocConflicts(f5.makeCtx());
    expect(f5.store.conflictStage(f5.run.id)!.attempts).toBe(1);

    const f6 = await makeFixture({ mergeable: false, mergeableState: 'dirty' });
    await enterByocConflictStage(f6.makeCtx(), (await f6.ports.github.pull(f6.run.pull!.number))!);
    await byocConflicts(f6.makeCtx());
    f6.ports.state.pulls[0]!.state = 'closed';
    await byocConflicts(f6.makeCtx());
    expect(f6.store.conflictAttempts(f6.run.id)[0]!.problemCode).toBe('PULL_CLOSED');

    const f9 = await makeFixture({ mergeable: true, mergeableState: 'clean' });
    const mergeSha = 'm'.repeat(40);
    f9.ports.state.files.set(mergeSha, new Map([['README.md', '# merged']]));
    f9.ports.state.ancestry.set(mergeSha, new Set([fakeBaseMainSha, f9.headSha]));
    f9.ports.state.pulls[0]!.baseSha = fakeBaseMainSha;
    f9.ports.state.pulls[0]!.mergeCommitSha = mergeSha;
    f9.ports.state.checkRuns.set(mergeSha, [
      { name: 'required-ci', status: 'completed', conclusion: 'success', url: null, appId: 10 },
    ]);
    const origBranch = f9.ports.github.branch.bind(f9.ports.github);
    vi.spyOn(f9.ports.github, 'branch').mockImplementation(async (ref) => {
      const b = await origBranch(ref);
      return b ? { ...b, requiredChecks: [{ context: 'required-ci', appId: 10 }] } : null;
    });
    f9.store.transition(f9.run.id, ['working'], 'resolving_conflicts');
    f9.store.startConflictStage(f9.run.id, f9.headSha);
    await byocConflicts(f9.makeCtx());
    expect(f9.store.run(f9.run.id)!.state).toBe('ready_for_review');
    expect(f9.store.conflictStage(f9.run.id)!.testMergeSha).toBe(mergeSha);

    const f10 = await makeFixture({ mergeable: true, mergeableState: 'clean' });
    f10.ports.state.files.set(f10.headSha, new Map([['src/app.ts', '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> main\n']]));
    f10.store.transition(f10.run.id, ['working'], 'resolving_conflicts');
    f10.store.startConflictStage(f10.run.id, f10.headSha);
    await byocConflicts(f10.makeCtx());
    expect(f10.store.conflictStage(f10.run.id)!.attempts).toBe(1);

    const f11 = await makeFixture({ mergeable: true, mergeableState: 'clean' });
    f11.ports.state.pulls[0]!.complete = false;
    f11.store.transition(f11.run.id, ['working'], 'resolving_conflicts');
    f11.store.startConflictStage(f11.run.id, f11.headSha);
    await byocConflicts(f11.makeCtx());
    expect(f11.store.conflictStage(f11.run.id)!.attempts).toBe(1);

    const f12 = await makeFixture({ mergeable: true, mergeableState: 'clean' });
    f12.ports.state.workflowRuns.push({
      id: 'wf-1', status: 'waiting', conclusion: null, event: 'pull_request',
      headSha: f12.headSha, pullNumbers: [f12.run.pull!.number], url: null,
    });
    f12.store.transition(f12.run.id, ['working'], 'resolving_conflicts');
    f12.store.startConflictStage(f12.run.id, f12.headSha);
    await byocConflicts(f12.makeCtx());
    expect(f12.store.run(f12.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'CONFLICT_CHECKS_BLOCKED' });

    const f13 = await makeFixture({ mergeable: false, mergeableState: 'dirty' });
    await enterByocConflictStage(f13.makeCtx(), (await f13.ports.github.pull(f13.run.pull!.number))!);
    await byocConflicts(f13.makeCtx());
    f13.ports.state.pulls[0]!.merged = true;
    f13.ports.state.pulls[0]!.state = 'closed';
    await byocConflicts(f13.makeCtx());
    expect(f13.store.conflictAttempts(f13.run.id)[0]!.outcome).toBe('resolved');
  });

  it('handles manualRecheck retries, exhausted attempts, base_missing, fresh PR drift, and deadline expiry during validation', async () => {
    const f16 = await makeFixture({ mergeable: false, mergeableState: 'dirty' });
    f16.store.transition(f16.run.id, ['working'], 'resolving_conflicts');
    f16.store.startConflictStage(f16.run.id, f16.headSha);
    f16.store.updateConflictStage(f16.run.id, { attempts: 1, manualRecheck: true });
    await byocConflicts(f16.makeCtx());
    expect(f16.store.conflictStage(f16.run.id)!.manualRecheck).toBe(false);
    f16.store.updateConflictStage(f16.run.id, { attempts: 3, manualRecheck: false });
    await byocConflicts(f16.makeCtx());
    expect(f16.store.run(f16.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'CONFLICT_RESOLUTION_FAILED' });

    const f17 = await makeFixture({ mergeable: true, mergeableState: 'clean' });
    f17.store.transition(f17.run.id, ['working'], 'resolving_conflicts');
    f17.store.startConflictStage(f17.run.id, f17.headSha);
    f17.store.updateConflictStage(f17.run.id, { attempts: 1, manualRecheck: true, expectedBaseSha: fakeBaseMainSha });
    await byocConflicts(f17.makeCtx());
    expect(f17.store.conflictStage(f17.run.id)!.manualRecheck).toBe(false);

    const f18 = await makeFixture({ mergeable: true, mergeableState: 'clean' });
    f18.store.transition(f18.run.id, ['working'], 'resolving_conflicts');
    f18.store.startConflictStage(f18.run.id, f18.headSha);
    vi.spyOn(f18.ports.github, 'fileForScan').mockResolvedValueOnce({ status: 'unavailable' });
    await byocConflicts(f18.makeCtx());
    expect(f18.store.conflictStage(f18.run.id)!.attempts).toBe(1);

    const f20 = await makeFixture({ mergeable: true, mergeableState: 'clean' });
    const mSha20 = '3'.repeat(40);
    f20.ports.state.files.set(mSha20, new Map([['README.md', '# m']]));
    f20.ports.state.ancestry.set(mSha20, new Set([fakeBaseMainSha, f20.headSha]));
    f20.ports.state.pulls[0]!.baseSha = fakeBaseMainSha;
    f20.ports.state.pulls[0]!.mergeCommitSha = mSha20;
    f20.ports.state.statuses.set(f20.headSha, [{ context: 'lint', state: 'pending', url: null }]);
    f20.ports.state.statuses.set(mSha20, [{ context: 'lint', state: 'success', url: null }]);
    const origBranch20 = f20.ports.github.branch.bind(f20.ports.github);
    vi.spyOn(f20.ports.github, 'branch').mockImplementation(async (ref) => {
      const b = await origBranch20(ref);
      return b ? { ...b, requiredChecks: [{ context: 'lint', appId: null }] } : null;
    });
    f20.store.transition(f20.run.id, ['working'], 'resolving_conflicts');
    f20.store.startConflictStage(f20.run.id, f20.headSha);
    await byocConflicts(f20.makeCtx());
    expect(f20.store.run(f20.run.id)!.state).toBe('ready_for_review');

    const f21 = await makeFixture({ mergeable: true, mergeableState: 'clean' });
    const mSha21 = '4'.repeat(40);
    f21.ports.state.files.set(mSha21, new Map([['README.md', '# m']]));
    f21.ports.state.ancestry.set(mSha21, new Set([fakeBaseMainSha, f21.headSha]));
    f21.ports.state.pulls[0]!.baseSha = fakeBaseMainSha;
    f21.ports.state.pulls[0]!.mergeCommitSha = mSha21;
    f21.ports.state.checkRuns.set(mSha21, [{ name: 'ci', status: 'completed', conclusion: 'failure', url: null }]);
    const origB21 = f21.ports.github.branch.bind(f21.ports.github);
    vi.spyOn(f21.ports.github, 'branch').mockImplementation(async (ref) => {
      const b = await origB21(ref);
      return b ? { ...b, requiredChecks: [{ context: 'ci', appId: null }] } : null;
    });
    f21.store.transition(f21.run.id, ['working'], 'resolving_conflicts');
    f21.store.startConflictStage(f21.run.id, f21.headSha);
    await byocConflicts(f21.makeCtx());
    expect(f21.store.conflictStage(f21.run.id)!.attempts).toBe(1);

    const f22 = await makeFixture({ mergeable: true, mergeableState: 'clean' });
    let branchCalls = 0;
    const origB22 = f22.ports.github.branch.bind(f22.ports.github);
    vi.spyOn(f22.ports.github, 'branch').mockImplementation(async (ref) => {
      branchCalls += 1;
      return branchCalls === 1 ? origB22(ref) : null;
    });
    f22.store.transition(f22.run.id, ['working'], 'resolving_conflicts');
    f22.store.startConflictStage(f22.run.id, f22.headSha);
    await byocConflicts(f22.makeCtx());
    expect(f22.store.run(f22.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'CONFLICT_BASE_NOT_CONTAINED' });

    const f23 = await makeFixture({ mergeable: true, mergeableState: 'clean' });
    let pullCalls = 0;
    const origPull23 = f23.ports.github.pull.bind(f23.ports.github);
    vi.spyOn(f23.ports.github, 'pull').mockImplementation(async (num) => {
      pullCalls += 1;
      const p = await origPull23(num);
      return pullCalls === 2 && p ? { ...p, mergeable: false, mergeableState: 'dirty' } : p;
    });
    f23.store.transition(f23.run.id, ['working'], 'resolving_conflicts');
    f23.store.startConflictStage(f23.run.id, f23.headSha);
    await byocConflicts(f23.makeCtx());
    expect(f23.store.conflictStage(f23.run.id)!.attempts).toBe(1);

    const f24 = await makeFixture({ mergeable: true, mergeableState: 'clean' });
    let pullCalls24 = 0;
    const origPull24 = f24.ports.github.pull.bind(f24.ports.github);
    vi.spyOn(f24.ports.github, 'pull').mockImplementation(async (num) => {
      pullCalls24 += 1;
      const p = await origPull24(num);
      return pullCalls24 === 2 && p ? { ...p, baseRef: 'release' } : p;
    });
    f24.store.transition(f24.run.id, ['working'], 'resolving_conflicts');
    f24.store.startConflictStage(f24.run.id, f24.headSha);
    await byocConflicts(f24.makeCtx());
    expect(f24.store.run(f24.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'CONFLICT_TARGET_UNSUPPORTED' });

    const f26 = await makeFixture({ mergeable: true, mergeableState: 'clean' });
    f26.store.transition(f26.run.id, ['working'], 'resolving_conflicts');
    f26.store.startConflictStage(f26.run.id, f26.headSha);
    const origChecks26 = f26.ports.github.checkRuns.bind(f26.ports.github);
    vi.spyOn(f26.ports.github, 'checkRuns').mockImplementation(async (sha) => {
      f26.advanceClock(2_000_000);
      return origChecks26(sha);
    });
    await byocConflicts(f26.makeCtx());
    expect(f26.store.run(f26.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'CONFLICT_RESOLUTION_TIMEOUT' });
  });

  it('covers auto merger fallback, active resolver timeout revocation, missing expectedBaseSha, indeterminate/drifted fresh PR, stopping guards, and deadline after branch fetch', async () => {
    // 1. merger.model === 'auto' falls back to implementer model/effort and empty headRef uses byocBranchName
    const f1 = await makeFixture({ mergeable: false, mergeableState: 'dirty' });
    f1.db.prepare("UPDATE runs SET merger_model = 'auto', implementer_effort = NULL WHERE id = ?").run(f1.run.id);
    f1.ports.state.pulls[0]!.headRef = '';
    await enterByocConflictStage(f1.makeCtx(), (await f1.ports.github.pull(f1.run.pull!.number))!);
    await byocConflicts(f1.makeCtx());
    const offer1 = vi.mocked(f1.byoc.enqueueLease).mock.calls[0]![0].offer;
    expect(offer1.model).toBe('gpt-5');
    expect(offer1.reasoningEffort).toBe('');
    expect(offer1.branchName).toBe(byocBranchName(42, f1.run.id));

    // 2. Timeout while resolver session is active revokes BYOC leases
    const f2 = await makeFixture({ mergeable: false, mergeableState: 'dirty' });
    await enterByocConflictStage(f2.makeCtx(), (await f2.ports.github.pull(f2.run.pull!.number))!);
    await byocConflicts(f2.makeCtx());
    f2.advanceClock(2_000_000);
    await byocConflicts(f2.makeCtx());
    expect(f2.byoc.revokeRunLeases).toHaveBeenCalledWith(f2.run.id, 'CONFLICT_RESOLUTION_TIMEOUT');
    expect(f2.store.run(f2.run.id)!.attentionCode).toBe('CONFLICT_RESOLUTION_TIMEOUT');

    // 3. handleActiveResolver with null expectedBaseSha -> CONFLICT_BASE_NOT_CONTAINED
    const f3 = await makeFixture({ mergeable: false, mergeableState: 'dirty' });
    await enterByocConflictStage(f3.makeCtx(), (await f3.ports.github.pull(f3.run.pull!.number))!);
    await byocConflicts(f3.makeCtx());
    const r3 = f3.store.activeSession(f3.run.id, 'resolver', null)!;
    const sha3 = '7'.repeat(40);
    f3.ports.state.files.set(sha3, new Map([['README.md', '# edited']]));
    f3.store.updateConflictStage(f3.run.id, { expectedBaseSha: null });
    f3.leases.get(r3.id)!.state = 'completed';
    f3.store.updateLocalTurn(r3.id, { status: 'completed', resultSha: sha3 });
    await byocConflicts(f3.makeCtx());
    expect(f3.store.conflictAttempts(f3.run.id)[0]!.problemCode).toBe('CONFLICT_BASE_NOT_CONTAINED');

    // 4. validateCleanByocPull: fresh PR indeterminate -> waits; fresh PR null -> waits; manualRecheck clean stage activity label
    const f4 = await makeFixture({ mergeable: true, mergeableState: 'clean' });
    f4.store.transition(f4.run.id, ['working'], 'resolving_conflicts');
    f4.store.startConflictStage(f4.run.id, f4.headSha);
    let calls4 = 0;
    const origPull4 = f4.ports.github.pull.bind(f4.ports.github);
    vi.spyOn(f4.ports.github, 'pull').mockImplementation(async (num) => {
      calls4 += 1;
      const p = await origPull4(num);
      return calls4 === 2 && p ? { ...p, mergeable: null, mergeableState: 'unknown' } : p;
    });
    await byocConflicts(f4.makeCtx());
    expect(f4.store.run(f4.run.id)!.state).toBe('resolving_conflicts');

    // Fresh PR head moved -> returns early
    calls4 = 0;
    vi.spyOn(f4.ports.github, 'pull').mockImplementation(async (num) => {
      calls4 += 1;
      const p = await origPull4(num);
      return calls4 === 2 && p ? { ...p, headSha: '9'.repeat(40) } : p;
    });
    await byocConflicts(f4.makeCtx());
    expect(f4.store.run(f4.run.id)!.state).toBe('resolving_conflicts');

    // Clean PR with attempts===0 and manualRecheck===true logs 'Conflict validation refreshed'
    vi.spyOn(f4.ports.github, 'pull').mockImplementation(origPull4);
    f4.store.updateConflictStage(f4.run.id, { manualRecheck: true });
    await byocConflicts(f4.makeCtx());
    expect(f4.store.run(f4.run.id)!.state).toBe('ready_for_review');
    expect(f4.store.activity(f4.run.id, 10).some((a) => a.label === 'Conflict validation refreshed')).toBe(true);

    // 5. enterByocConflictStage & byocConflicts return early when stopping/terminal, or pull===null
    const f5 = await makeFixture({ mergeable: true, mergeableState: 'clean' });
    f5.store.transition(f5.run.id, ['working'], 'stopping');
    await enterByocConflictStage(f5.makeCtx(), (await f5.ports.github.pull(f5.run.pull!.number))!);
    await byocConflicts(f5.makeCtx());
    expect(f5.store.conflictStage(f5.run.id)).toBeUndefined();

    const f6 = await makeFixture({ mergeable: false, mergeableState: 'dirty' });
    f6.store.transition(f6.run.id, ['working'], 'resolving_conflicts');
    f6.store.startConflictStage(f6.run.id, f6.headSha);
    // Advance clock during github.branch fetch -> hits post-branch deadline timeout
    const origBranch6 = f6.ports.github.branch.bind(f6.ports.github);
    vi.spyOn(f6.ports.github, 'branch').mockImplementationOnce(async (ref) => {
      f6.advanceClock(2_000_000);
      return origBranch6(ref);
    });
    await byocConflicts(f6.makeCtx());
    expect(f6.store.run(f6.run.id)!.attentionCode).toBe('CONFLICT_RESOLUTION_TIMEOUT');

    // 6. Clean PR with attempts>0 failing checks uses post-resolution message
    const f7 = await makeFixture({ mergeable: true, mergeableState: 'clean' });
    f7.ports.state.ancestry.set(f7.headSha, new Set([fakeBaseMainSha]));
    f7.ports.state.checkRuns.set(f7.headSha, [{ name: 'ci', status: 'completed', conclusion: 'failure', url: null }]);
    f7.store.transition(f7.run.id, ['working'], 'resolving_conflicts');
    f7.store.startConflictStage(f7.run.id, f7.headSha);
    f7.store.updateConflictStage(f7.run.id, { attempts: 1, manualRecheck: true, expectedBaseSha: fakeBaseMainSha });
    await byocConflicts(f7.makeCtx());
    expect(f7.store.conflictStage(f7.run.id)!.manualRecheck).toBe(false);

    // 7. handleActiveResolver: conflict markers present in pushed diff & custom failed errorNote & custom timeoutSecs
    const f8 = await makeFixture({ mergeable: false, mergeableState: 'dirty' });
    await enterByocConflictStage(f8.makeCtx(), (await f8.ports.github.pull(f8.run.pull!.number))!);
    await byocConflicts({ ...f8.makeCtx(), timeoutSecs: 600 });
    expect(vi.mocked(f8.byoc.enqueueLease).mock.calls[0]![0].offer.timeoutSecs).toBe(600);
    const r8a = f8.store.activeSession(f8.run.id, 'resolver', null)!;
    const shaMarkers = '8'.repeat(40);
    f8.ports.state.files.set(shaMarkers, new Map([['src/conflict.ts', '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> main\n']]));
    f8.ports.state.ancestry.set(shaMarkers, new Set([fakeBaseMainSha, f8.headSha]));
    f8.leases.get(r8a.id)!.state = 'completed';
    f8.store.updateLocalTurn(r8a.id, { status: 'completed', resultSha: shaMarkers });
    await byocConflicts(f8.makeCtx());
    expect(f8.store.conflictAttempts(f8.run.id)[0]!.problemCode).toBe('CONFLICT_MARKERS_PRESENT');

    await byocConflicts(f8.makeCtx());
    const r8b = f8.store.activeSession(f8.run.id, 'resolver', null)!;
    f8.leases.get(r8b.id)!.state = 'failed';
    f8.store.updateLocalTurn(r8b.id, { status: 'aborted', errorNote: 'Custom resolver abort' });
    await byocConflicts(f8.makeCtx());
    expect(f8.store.conflictAttempts(f8.run.id)[1]!.problemNote).toBe('Custom resolver abort');

    // 8. Settled PR with no conflict attempt, null pull, and stopping during branch fetch in enterByocConflictStage & byocConflicts
    const f9 = await makeFixture({ mergeable: false, mergeableState: 'dirty' });
    f9.store.transition(f9.run.id, ['working'], 'resolving_conflicts');
    f9.ports.state.pulls[0]!.state = 'closed';
    await byocConflicts(f9.makeCtx());
    expect(f9.store.conflictAttempts(f9.run.id)).toHaveLength(0);

    const f10 = await makeFixture({ mergeable: true, mergeableState: 'clean' });
    const origBranch10 = f10.ports.github.branch.bind(f10.ports.github);
    vi.spyOn(f10.ports.github, 'branch').mockImplementationOnce(async (ref) => {
      f10.store.transition(f10.run.id, ['working'], 'stopping');
      return origBranch10(ref);
    });
    await enterByocConflictStage(f10.makeCtx(), (await f10.ports.github.pull(f10.run.pull!.number))!);
    expect(f10.store.conflictStage(f10.run.id)).toBeUndefined();

    const f11 = await makeFixture({ mergeable: false, mergeableState: 'dirty' });
    f11.store.transition(f11.run.id, ['working'], 'resolving_conflicts');
    const origBranch11 = f11.ports.github.branch.bind(f11.ports.github);
    vi.spyOn(f11.ports.github, 'branch').mockImplementationOnce(async (ref) => {
      f11.store.transition(f11.run.id, ['resolving_conflicts'], 'stopping');
      return origBranch11(ref);
    });
    await byocConflicts(f11.makeCtx());
    expect(f11.byoc.enqueueLease).not.toHaveBeenCalled();

    // byocConflicts with pull === null returns cleanly
    const ctxNoPull = f11.makeCtx();
    await byocConflicts({ ...ctxNoPull, run: { ...ctxNoPull.run, pull: null } });

    // enterByocConflictStage skips cleanly when existingStage has attempts === 0 and manualRecheck === false
    const f12 = await makeFixture({ mergeable: true, mergeableState: 'clean' });
    f12.store.startConflictStage(f12.run.id, f12.headSha);
    await enterByocConflictStage(f12.makeCtx(), (await f12.ports.github.pull(f12.run.pull!.number))!);
    expect(f12.store.run(f12.run.id)!.state).toBe('ready_for_review');
  });

  it('allows unchanged inherited .github/workflows changes from verified merge base and caches clean conflict-marker scans across pending-check ticks', async () => {
    const f = await makeFixture({ mergeable: false, mergeableState: 'dirty' });
    const baseSha = '5'.repeat(40);
    const resolvedSha = '6'.repeat(40);
    f.ports.state.branchHeads.set('main', baseSha);
    f.ports.state.files.set(
      f.headSha,
      new Map([
        ['README.md', '# pr'],
        ['src/app.ts', 'export const v = 1;\n'],
      ]),
    );
    f.ports.state.files.set(
      baseSha,
      new Map([
        ['README.md', '# main'],
        ['.github/workflows/ci.yml', 'name: CI updated on main\n'],
        ['src/app.ts', 'export const v = 2;\n'],
      ]),
    );
    f.ports.state.files.set(
      resolvedSha,
      new Map([
        ['README.md', '# merged'],
        ['.github/workflows/ci.yml', 'name: CI updated on main\n'],
        ['src/app.ts', 'export const v = 3;\n'],
      ]),
    );
    f.ports.state.ancestry.set(resolvedSha, new Set([baseSha, f.headSha]));
    f.store.transition(f.run.id, ['working'], 'resolving_conflicts');
    await byocConflicts(f.makeCtx());

    const resolver = f.store.activeSession(f.run.id, 'resolver', null)!;
    f.leases.get(resolver.id)!.state = 'completed';
    f.store.updateLocalTurn(resolver.id, { status: 'completed', resultSha: resolvedSha });

    // Resolver merge commit preserves main's .github/workflows/ci.yml unchanged -> accepted!
    await byocConflicts(f.makeCtx());
    expect(f.store.conflictStage(f.run.id)?.expectedHeadSha).toBe(resolvedSha);
    await byocConflicts(f.makeCtx());
    expect(f.store.run(f.run.id)).toMatchObject({ state: 'resolving_conflicts', pull: { headSha: f.headSha } });
    expect(f.leases.size).toBe(1);

    // Repeated validation ticks while required checks stay pending must NOT re-download PR files.
    f.ports.state.pulls[0]!.headSha = resolvedSha;
    f.ports.state.pulls[0]!.mergeable = true;
    f.ports.state.pulls[0]!.mergeableState = 'clean';
    f.ports.state.checkRuns.set(resolvedSha, [{
      name: 'ci', status: 'in_progress', conclusion: null, url: null,
    }]);
    const pullFilesSpy = vi.spyOn(f.ports.github, 'pullFiles');
    const fileForScanSpy = vi.spyOn(f.ports.github, 'fileForScan');

    await byocConflicts(f.makeCtx());
    const firstPullFilesCalls = pullFilesSpy.mock.calls.length;
    const firstFileScanCalls = fileForScanSpy.mock.calls.length;
    expect(firstPullFilesCalls).toBe(1);
    expect(firstFileScanCalls).toBeGreaterThan(0);

    await byocConflicts(f.makeCtx());
    expect(pullFilesSpy.mock.calls.length).toBe(firstPullFilesCalls);
    expect(fileForScanSpy.mock.calls.length).toBe(firstFileScanCalls);
  });
});
