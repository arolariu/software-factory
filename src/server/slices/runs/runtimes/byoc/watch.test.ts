import type SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openMigratedTestDb } from '../../../../core/persistence/test-db.test-helper.js';
import { createRunEffects } from '../../store/run-effects.js';
import { createRunStore } from '../../store/store.js';
import { createEffectsRunner } from '../../effects-runner.js';
import { createFakePorts, fakeBaseMainSha, seedRun } from '../../fake-ports.js';
import type { PhaseContext } from '../../phase.js';
import { byocBranchName, type ByocPhaseContext, type ByocRuntimePort } from './context.js';
import { byocConflicts } from './conflicts.js';
import { byocWatch, watchByocPull } from './watch.js';

const databases: SQLite.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

const runnerId = '11111111-1111-4111-8111-111111111111';

async function makeFixture() {
  const db = openMigratedTestDb();
  databases.push(db);
  const clock = 400_000;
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
  const headSha = 'a'.repeat(40);
  ports.state.files.set(fakeBaseMainSha, new Map([['README.md', '# repo']]));
  ports.state.files.set(headSha, new Map([['README.md', '# repo']]));
  ports.state.branchHeads.set(branch, headSha);
  const pull = await ports.github.createPull({
    title: run.title,
    body: 'Closes #42',
    head: branch,
    base: 'main',
    draft: true,
  });
  store.setPull(run.id, { number: pull.number, url: pull.url, headSha, draft: true });

  const byoc: ByocRuntimePort = {
    enqueueLease: vi.fn(() => { throw new Error('unused'); }),
    getActiveLeaseForSession: vi.fn(() => null),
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
      instructionPin: (_runId, role) => ({ digest: `digest-${role}`, builtinTools: ['get_run_context'] }),
      store,
      effects: runner,
      phaseCtx,
      remoteUrl: 'https://github.com/org/repo.git',
      author: { name: 'alice', email: '14+alice@users.noreply.github.com' },
      now,
      newId: () => `id-${++ids}`,
    };
  };

  return { store, ports, byoc, run, headSha, makeCtx };
}

describe('byocWatch', () => {
  it('completes the run and revokes BYOC leases when PR merges without ever holding for visual evidence', async () => {
    const { store, ports, byoc, run, makeCtx } = await makeFixture();
    store.transition(run.id, ['planning'], 'ready_for_review');
    ports.state.pulls[0]!.merged = true;
    ports.state.pulls[0]!.state = 'closed';

    const watched = await watchByocPull(makeCtx());
    expect(watched).toEqual({ status: 'settled', merged: true });
    expect(store.run(run.id)!.state).toBe('completed');
    expect(byoc.revokeRunLeases).toHaveBeenCalledWith(run.id, 'RUN_COMPLETED');
  });

  it('transitions to needs_attention PULL_CLOSED and revokes leases when PR is closed unmerged', async () => {
    const { store, ports, byoc, run, makeCtx } = await makeFixture();
    store.transition(run.id, ['planning'], 'awaiting_approval');
    ports.state.pulls[0]!.merged = false;
    ports.state.pulls[0]!.state = 'closed';

    const watched = await watchByocPull(makeCtx());
    expect(watched).toEqual({ status: 'settled', merged: false });
    expect(store.run(run.id)!.state).toBe('needs_attention');
    expect(store.run(run.id)!.attentionCode).toBe('PULL_CLOSED');
    expect(byoc.revokeRunLeases).toHaveBeenCalledWith(run.id, 'PULL_CLOSED');
  });

  it('transitions a ready_for_review run to resolving_conflicts when the PR becomes conflicted', async () => {
    const { store, ports, run, headSha, makeCtx } = await makeFixture();
    store.transition(run.id, ['planning'], 'ready_for_review');
    store.startConflictStage(run.id, headSha);
    store.updateConflictStage(run.id, { outcome: 'skipped' });
    ports.state.pulls[0]!.mergeable = false;
    ports.state.pulls[0]!.mergeableState = 'dirty';

    await byocWatch(makeCtx());
    expect(store.run(run.id)!.state).toBe('resolving_conflicts');
  });

  it.each([
    { change: 'rewind', attentionCode: 'CONFLICT_BASE_NOT_CONTAINED' },
    { change: 'forward replay', attentionCode: 'CONFLICT_RESOLUTION_WAITING' },
    { change: 'new correction', attentionCode: null },
  ])('revalidates a watched branch after a verified correction ($change)', async ({ change, attentionCode }) => {
    const { store, ports, run, headSha, makeCtx, byoc } = await makeFixture();
    const pull = ports.state.pulls[0]!;
    const merge = ports.copilot.commit(pull.number, { 'src/app.ts': 'integrated base' });
    ports.state.ancestry.get(merge)!.add(fakeBaseMainSha);
    const questioned = ports.copilot.commit(pull.number, { 'src/app.ts': 'unconfirmed choice' });
    const session = store.addSession({
      runId: run.id, pieceId: null, role: 'resolver', workMode: 'byoc', model: 'gpt-5',
      reasoningEffort: null, sessionId: null, headSha, pendingTurnId: null,
    });
    store.addLocalTurn({ sessionRowId: session.id, runId: run.id, passKind: 'resolve_conflicts', baseSha: headSha });
    store.updateLocalTurn(session.id, {
      status: 'failed', errorCode: 'AGENT_QUESTION', resultSha: change === 'rewind' ? null : questioned,
    });
    store.updateSession(session.id, { active: false });
    store.transition(run.id, ['planning'], 'resolving_conflicts');
    store.resetConflictStage(run.id, questioned);
    store.updateConflictStage(run.id, { attempts: 1 });
    const corrected = change === 'rewind' ? ports.copilot.commit(pull.number, { 'src/app.ts': 'owner correction' }) : merge;
    pull.headSha = corrected;
    await byocConflicts(makeCtx());
    expect(store.run(run.id)).toMatchObject({ state: 'ready_for_review', pull: { headSha: corrected } });

    pull.headSha = questioned;
    if (change === 'new correction') ports.copilot.commit(pull.number, { 'src/app.ts': 'owner correction' });
    await byocWatch(makeCtx());
    expect(store.run(run.id)).toMatchObject({ state: 'resolving_conflicts', pull: { headSha: corrected } });
    await byocConflicts(makeCtx());
    expect(store.run(run.id)).toMatchObject({
      state: attentionCode ? 'needs_attention' : 'ready_for_review', attentionCode,
      pull: { headSha: attentionCode ? corrected : pull.headSha },
    });
    expect(byoc.enqueueLease).not.toHaveBeenCalled();
  });

  it('handles missing PR, draft sync, first-time clean skip, changed head recheck, and preserved expectedBaseSha', async () => {
    const { store, ports, run, headSha, makeCtx } = await makeFixture();
    // 1. Open PR updates draft flag
    ports.state.pulls[0]!.draft = false;
    const open = await watchByocPull(makeCtx());
    expect(open.status).toBe('open');
    expect(store.run(run.id)!.pull!.draft).toBe(false);

    // 2. First-time byocWatch on clean PR skips conflict stage
    store.transition(run.id, ['planning'], 'ready_for_review');
    ports.state.pulls[0]!.mergeable = true;
    ports.state.pulls[0]!.mergeableState = 'clean';
    await byocWatch(makeCtx());
    expect(store.conflictStage(run.id)!.outcome).toBe('skipped');
    expect(store.run(run.id)!.state).toBe('ready_for_review');

    // 3. Clean PR with current evidence remains in ready_for_review
    await byocWatch(makeCtx());
    expect(store.run(run.id)!.state).toBe('ready_for_review');

    // 4. Failed conflict stage is ignored by watch
    store.updateConflictStage(run.id, {
      outcome: 'failed',
      problemCode: 'CONFLICT_RESOLUTION_FAILED',
      expectedBaseSha: fakeBaseMainSha,
    });
    await byocWatch(makeCtx());
    expect(store.run(run.id)!.state).toBe('ready_for_review');

    // 5. Resolved stage whose PR becomes conflicted preserves expectedBaseSha and re-enters resolving_conflicts
    store.updateConflictStage(run.id, {
      outcome: 'resolved',
      problemCode: null,
      expectedBaseSha: fakeBaseMainSha,
    });
    ports.state.pulls[0]!.mergeable = false;
    ports.state.pulls[0]!.mergeableState = 'dirty';
    await byocWatch(makeCtx());
    expect(store.run(run.id)!.state).toBe('resolving_conflicts');
    expect(store.conflictStage(run.id)!.expectedBaseSha).toBe(fakeBaseMainSha);

    // 6. Fresh ready_for_review with changed PR head transitions with manualRecheck=true
    const run2 = seedRun(
      // reuse a second fixture for clean no-stage changed head & pull===null
      ...(() => {
        const db2 = openMigratedTestDb();
        databases.push(db2);
        db2.exec(`
          INSERT INTO users VALUES ('alice');
          INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','alice','github','github.com','14');
          INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
            VALUES ('repo','github','github.com','5','7','https://github.com/org/repo');
          INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn','repo','alice','identity',1);
          INSERT INTO runners (id,user_id,name,public_key,platform,arch,version,protocol_version,state,is_default,capacity,created_at,updated_at)
            VALUES ('${runnerId}','alice','dev-box','pk-1','linux','x64','1.0.0',1,'paired',1,2,1,1);
        `);
        const s2 = createRunStore(db2, () => 400_000);
        return [db2, s2] as const;
      })(),
      { workMode: 'byoc', runnerId, parentIssueNumber: 43, workItemKey: '43' },
    );
    const ctx2 = makeCtx();
    expect(await watchByocPull({ ...ctx2, run: run2 })).toEqual({ status: 'none' });

    // Trigger no-stage changed head on main fixture
    store.transition(run.id, ['resolving_conflicts'], 'ready_for_review');
    // Delete conflict stage directly via a fresh run with mismatched headSha
    const { store: s3, ports: p3, run: r3, makeCtx: makeCtx3 } = await makeFixture();
    s3.transition(r3.id, ['planning'], 'ready_for_review');
    p3.state.pulls[0]!.headSha = 'b'.repeat(40);
    p3.state.pulls[0]!.mergeable = true;
    p3.state.pulls[0]!.mergeableState = 'clean';
    await byocWatch(makeCtx3());
    expect(s3.run(r3.id)!.state).toBe('resolving_conflicts');
    expect(s3.conflictStage(r3.id)!.manualRecheck).toBe(true);
    expect(headSha).not.toBe('b'.repeat(40));
  });

  it('retires active sessions on merge and close, skips re-revoking on repeated close, and enters resolving_conflicts on conflicted no-stage PR', async () => {
    // 1. Active session retired on PR merge
    const f1 = await makeFixture();
    f1.store.transition(f1.run.id, ['planning'], 'ready_for_review');
    const s1 = f1.store.addSession({
      runId: f1.run.id, pieceId: null, role: 'planner', workMode: 'byoc', model: 'gpt-5',
      reasoningEffort: null, sessionId: null, headSha: f1.headSha, pendingTurnId: 'planner_initial',
    });
    f1.ports.state.pulls[0]!.merged = true;
    f1.ports.state.pulls[0]!.state = 'closed';
    await byocWatch(f1.makeCtx());
    expect(f1.store.sessions(f1.run.id).find((s) => s.id === s1.id)!.active).toBe(false);
    expect(f1.byoc.revokeRunLeases).toHaveBeenCalledWith(f1.run.id, 'RUN_COMPLETED');

    // 2. Active session retired on PR close, and repeated watch on PULL_CLOSED does not re-revoke
    const f2 = await makeFixture();
    f2.store.transition(f2.run.id, ['planning'], 'working');
    const s2 = f2.store.addSession({
      runId: f2.run.id, pieceId: null, role: 'planner', workMode: 'byoc', model: 'gpt-5',
      reasoningEffort: null, sessionId: null, headSha: f2.headSha, pendingTurnId: 'planner_initial',
    });
    f2.ports.state.pulls[0]!.merged = false;
    f2.ports.state.pulls[0]!.state = 'closed';
    await watchByocPull(f2.makeCtx());
    expect(f2.store.sessions(f2.run.id).find((s) => s.id === s2.id)!.active).toBe(false);
    expect(f2.byoc.revokeRunLeases).toHaveBeenCalledTimes(1);
    // Repeated watch when already PULL_CLOSED does not revoke again
    await watchByocPull(f2.makeCtx());
    expect(f2.byoc.revokeRunLeases).toHaveBeenCalledTimes(1);

    // 3. byocWatch returns early when run is not in ready_for_review
    const f3 = await makeFixture();
    f3.store.transition(f3.run.id, ['planning'], 'working');
    await byocWatch(f3.makeCtx());
    expect(f3.store.conflictStage(f3.run.id)).toBeUndefined();

    // 4. First-time byocWatch on conflicted PR with matching headSha enters resolving_conflicts without manualRecheck
    const f4 = await makeFixture();
    f4.store.transition(f4.run.id, ['planning'], 'ready_for_review');
    f4.ports.state.pulls[0]!.mergeable = false;
    f4.ports.state.pulls[0]!.mergeableState = 'dirty';
    await byocWatch(f4.makeCtx());
    expect(f4.store.run(f4.run.id)!.state).toBe('resolving_conflicts');
    expect(f4.store.conflictStage(f4.run.id)!.manualRecheck).toBe(false);
  });
});
