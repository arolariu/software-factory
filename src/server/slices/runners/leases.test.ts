import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiFailure } from '../../core/http/problems.js';
import { openMigratedFileTestDb } from '../../core/persistence/test-db.test-helper.js';
import {
  createByocLeaseStore,
  LAPSE_WINDOW_MS,
  OFFER_TIMEOUT_MS,
  toLeaseOfferParams,
  type ByocLeaseOfferPayload,
  type ByocLeaseStore,
} from './leases.js';

function sampleOffer(overrides?: Partial<ByocLeaseOfferPayload>): ByocLeaseOfferPayload {
  return {
    repoUrl: 'https://github.com/org/repo.git',
    defaultBranch: 'main',
    branchName: 'factory/issue-7-run12345',
    baseSha: 'a'.repeat(40),
    expectedHeadSha: null,
    headMustExist: false,
    allowedWritePrefixes: ['docs/plans/issue-7/'],
    model: 'claude-sonnet-4.5',
    reasoningEffort: 'medium',
    instructions: 'Plan issue #7',
    prompt: 'Create adr.md and plan.md',
    loadoutDigest: 'b'.repeat(64),
    author: { name: 'Software Factory', email: 'factory@example.com' },
    commitMessage: 'Plan issue #7',
    pushBranch: true,
    timeoutSecs: 1800,
    ...overrides,
  };
}

interface Harness {
  dir: string;
  db: SQLite.Database;
  leases: ByocLeaseStore;
  now: () => number;
  advance: (ms: number) => void;
  seedRunAndSession: (runId: string, sessionId: string, runnerId?: string, role?: 'planner' | 'implementer' | 'reviewer' | 'resolver') => void;
  seedRunner: (runnerId: string, key: string) => void;
}

function createHarness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'factory-byoc-leases-'));
  const db = openMigratedFileTestDb(join(dir, 'factory.sqlite'));

  let clock = 1_700_000_000_000;
  const now = () => clock;
  const advance = (ms: number) => {
    clock += ms;
  };

  db.exec(`
    INSERT INTO users (id) VALUES ('u-owner');
    INSERT INTO identities (id, user_id, provider, issuer, subject, display_name)
    VALUES ('ident-1', 'u-owner', 'github', 'github.com', '42', 'Owner');
    INSERT INTO repositories (id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url)
    VALUES ('repo-1', 'github', 'github.com', 'org/repo', '101', 'https://github.com/org/repo');
    INSERT INTO repo_connections (id, repo_id, user_id, identity_id, connected_at)
    VALUES ('conn-1', 'repo-1', 'u-owner', 'ident-1', 1);
  `);

  const seedRunner = (runnerId: string, key: string) => {
    db.prepare(`
      INSERT INTO runners (
        id, user_id, public_key, name, platform, arch, version, protocol_version,
        state, is_default, metadata_revision, capacity, running_sessions, parked_sessions,
        engine_available, copilot_token_lent, created_at, updated_at
      ) VALUES (?, 'u-owner', ?, 'Runner', 'linux', 'x64', '0.2.0', 1,
        'paired', 0, 1, 2, 0, 0, 1, 0, ?, ?)
    `).run(runnerId, key, clock, clock);
  };

  seedRunner('runner-1', '1'.repeat(64));
  seedRunner('runner-2', '2'.repeat(64));

  const seedRunAndSession = (
    runId: string,
    sessionId: string,
    runnerId = 'runner-1',
    role: 'planner' | 'implementer' | 'reviewer' | 'resolver' = 'planner',
  ) => {
    const existingRun = db.prepare<[string], { id: string }>('SELECT id FROM runs WHERE id = ?').get(runId);
    if (!existingRun) {
      db.prepare(`
        INSERT INTO runs (
          id, requester_id, connection_id, repo_id, identity_id, connection_generation,
          copilot_account_id, repo_owner, repo_name, provider_repo_id, default_branch,
          requester_login, requester_github_id, work_item_key, parent_issue_number, title,
          issue_url, work_mode, planner_model, implementer_model, reviewer_model,
          reviewer_same_family, state, next_poll_at, created_at, updated_at, runner_id
        ) VALUES (
          ?, 'u-owner', 'conn-1', 'repo-1', 'ident-1', 1,
          'acc-1', 'org', 'repo', '101', 'main',
          'owner', '42', ?, 7, 'Fix bug',
          'https://github.com/org/repo/issues/7', 'byoc', 'm-p', 'm-i', 'm-r',
          0, 'planning', ?, ?, ?, ?
        )
      `).run(runId, `issue-${runId}`, clock, clock, clock, runnerId);
    }

    let pieceId: string | null = null;
    if (role === 'implementer' || role === 'reviewer') {
      pieceId = 'p1';
      const existingPiece = db
        .prepare<[string, string], { piece_id: string }>('SELECT piece_id FROM run_pieces WHERE run_id = ? AND piece_id = ?')
        .get(runId, pieceId);
      if (!existingPiece) {
        db.prepare(`
          INSERT INTO run_pieces (
            run_id, piece_id, ordinal, title, scope, acceptance_checks, depends_on, state, updated_at
          ) VALUES (?, ?, 1, 'Piece 1', 'Scope', '["Check"]', '[]', 'implementing', ?)
        `).run(runId, pieceId, clock);
      }
    }

    db.prepare(`
      INSERT INTO run_sessions (
        id, run_id, piece_id, role, work_mode, model, active, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'byoc', 'm-p', 1, ?, ?)
    `).run(sessionId, runId, pieceId, role, clock, clock);
  };

  const leases = createByocLeaseStore(db, now);
  return { dir, db, leases, now, advance, seedRunAndSession, seedRunner };
}

describe('ByocLeaseStore', () => {
  let h: Harness;

  beforeEach(() => {
    h = createHarness();
  });

  afterEach(() => {
    h.db.close();
    rmSync(h.dir, { recursive: true, force: true });
  });

  it('enqueues leases in FIFO order, transitions queued -> offered -> active, and bumps epoch on re-offer', () => {
    h.seedRunAndSession('run-1', 'sess-1');
    h.seedRunAndSession('run-2', 'sess-2');

    const l1 = h.leases.enqueueLease({
      runId: 'run-1',
      sessionRowId: 'sess-1',
      runnerId: 'runner-1',
      role: 'planner',
      passKind: 'planner_initial',
      offer: sampleOffer(),
    });
    h.advance(100);
    const l2 = h.leases.enqueueLease({
      runId: 'run-2',
      sessionRowId: 'sess-2',
      runnerId: 'runner-1',
      role: 'planner',
      passKind: 'planner_initial',
      offer: sampleOffer({ allowedWritePrefixes: undefined }),
    });

    expect(l1.state).toBe('queued');
    expect(l1.epoch).toBe(1);
    expect(h.leases.listQueuedLeases().map((l) => l.id)).toEqual([l1.id, l2.id]);
    expect(h.leases.getActiveLeaseForSession('sess-1')?.id).toBe(l1.id);

    // First offer keeps epoch = 1
    const offered1 = h.leases.markOffered(l1.id)!;
    expect(offered1.state).toBe('offered');
    expect(offered1.epoch).toBe(1);
    expect(offered1.offeredAt).toBe(h.now());
    const wire = toLeaseOfferParams(offered1);
    expect(wire).toMatchObject({
      leaseId: l1.id,
      epoch: 1,
      runId: 'run-1',
      sessionId: 'sess-1',
      role: 'planner',
      passKind: 'planner_initial',
      allowedWritePrefixes: ['docs/plans/issue-7/'],
    });
    expect('allowedWritePrefixes' in toLeaseOfferParams(l2)).toBe(false);

    // Decline #1 -> back to queued; re-offer bumps epoch to 2
    const dec1 = h.leases.recordOfferDeclineOrTimeout(l1.id, 1, 'CAPACITY_FULL')!;
    expect(dec1.failed).toBe(false);
    expect(dec1.lease.state).toBe('queued');
    expect(dec1.lease.consecutiveDeclines).toBe(1);

    const offered2 = h.leases.markOffered(l1.id)!;
    expect(offered2.state).toBe('offered');
    expect(offered2.epoch).toBe(2);

    // Accept with stale epoch returns null; with current epoch moves to active and resets consecutiveDeclines
    expect(h.leases.markAccepted(l1.id, 1)).toBeNull();
    const active = h.leases.markAccepted(l1.id, 2)!;
    expect(active.state).toBe('active');
    expect(active.consecutiveDeclines).toBe(0);
    expect(active.acceptedAt).toBe(h.now());
  });

  it('fails a lease after 3 consecutive declines or offer timeouts', () => {
    h.seedRunAndSession('run-1', 'sess-1');
    const lease = h.leases.enqueueLease({
      runId: 'run-1',
      sessionRowId: 'sess-1',
      runnerId: 'runner-1',
      role: 'planner',
      passKind: 'planner_initial',
      offer: sampleOffer(),
    });

    const o1 = h.leases.markOffered(lease.id)!;
    h.advance(OFFER_TIMEOUT_MS);
    expect(h.leases.listTimedOutOffers().map((l) => l.id)).toEqual([lease.id]);
    expect(h.leases.recordOfferDeclineOrTimeout(lease.id, o1.epoch, 'OFFER_TIMEOUT')?.failed).toBe(false);

    const o2 = h.leases.markOffered(lease.id)!;
    expect(o2.epoch).toBe(2);
    expect(h.leases.recordOfferDeclineOrTimeout(lease.id, o2.epoch, 'ENGINE_UNAVAILABLE')?.failed).toBe(false);

    const o3 = h.leases.markOffered(lease.id)!;
    expect(o3.epoch).toBe(3);
    const final = h.leases.recordOfferDeclineOrTimeout(lease.id, o3.epoch, 'ENGINE_UNAVAILABLE')!;
    expect(final.failed).toBe(true);
    expect(final.lease.state).toBe('failed');
    expect(final.lease.errorCode).toBe('ENGINE_UNAVAILABLE');
    expect(final.lease.errorCategory).toBe('startup');
    expect(final.lease.endedAt).toBe(h.now());
  });

  it('validates lease ownership, state, and epoch (Review Focus #3)', () => {
    h.seedRunAndSession('run-1', 'sess-1');
    const lease = h.leases.enqueueLease({
      runId: 'run-1',
      sessionRowId: 'sess-1',
      runnerId: 'runner-1',
      role: 'planner',
      passKind: 'planner_initial',
      offer: sampleOffer(),
    });

    // Missing, queued, and offered are not current -> REVOKED
    expect(h.leases.validateCurrentLease('runner-1', 'missing', 1)).toEqual({ ok: false, detail: 'REVOKED' });
    expect(h.leases.validateCurrentLease('runner-1', lease.id, 1)).toEqual({ ok: false, detail: 'REVOKED' });
    h.leases.markOffered(lease.id);
    expect(h.leases.validateCurrentLease('runner-1', lease.id, 1)).toEqual({ ok: false, detail: 'REVOKED' });

    // Accepted -> current for owning runner and exact epoch
    h.leases.markAccepted(lease.id, 1);
    expect(h.leases.validateCurrentLease('runner-1', lease.id, 1).ok).toBe(true);
    expect(h.leases.validateCurrentLease('runner-2', lease.id, 1)).toEqual({ ok: false, detail: 'MOVED' });
    expect(h.leases.validateCurrentLease('runner-1', lease.id, 99)).toEqual({ ok: false, detail: 'EPOCH_STALE' });

    // Lapsed -> LAPSED
    h.leases.markLapsedForRunner('runner-1');
    expect(h.leases.validateCurrentLease('runner-1', lease.id, 1)).toEqual({ ok: false, detail: 'LAPSED' });

    // Revoked -> REVOKED
    h.leases.revokeRunLeases('run-1', 'OWNER_STOPPED');
    expect(h.leases.validateCurrentLease('runner-1', lease.id, 1)).toEqual({ ok: false, detail: 'REVOKED' });
  });

  it('lapses, readopts matching heldSessions at epoch + 1, fails missing ones with SESSION_MISSING, and expires lapsed leases after 30 min', () => {
    h.seedRunAndSession('run-1', 'sess-1');
    h.seedRunAndSession('run-2', 'sess-2');
    h.seedRunAndSession('run-3', 'sess-3');

    const l1 = h.leases.enqueueLease({
      runId: 'run-1',
      sessionRowId: 'sess-1',
      runnerId: 'runner-1',
      role: 'planner',
      passKind: 'planner_initial',
      offer: sampleOffer(),
    });
    const l2 = h.leases.enqueueLease({
      runId: 'run-2',
      sessionRowId: 'sess-2',
      runnerId: 'runner-1',
      role: 'planner',
      passKind: 'planner_initial',
      offer: sampleOffer(),
    });
    const l3 = h.leases.enqueueLease({
      runId: 'run-3',
      sessionRowId: 'sess-3',
      runnerId: 'runner-2',
      role: 'planner',
      passKind: 'planner_initial',
      offer: sampleOffer(),
    });

    for (const l of [l1, l2, l3]) {
      h.leases.markOffered(l.id);
      h.leases.markAccepted(l.id, 1);
    }

    // Open a question on l1 so readoption restores waiting_owner
    h.leases.askQuestion({
      id: 'q-open',
      runId: 'run-1',
      leaseId: l1.id,
      sessionRowId: 'sess-1',
      question: 'Which approach?',
    });

    const lapsedR1 = h.leases.markLapsedForRunner('runner-1');
    expect(lapsedR1).toHaveLength(2);
    expect(h.leases.countUsedSlots(h.now()).total).toBe(3);

    // Reconnect runner-1 holding only l1 -> l1 readopted at epoch 2 (waiting_owner), l2 failed SESSION_MISSING
    const reconciled = h.leases.reconcileHeldSessions('runner-1', [
      { leaseId: l1.id, epoch: 1, sessionId: 'sess-1', state: 'waiting_owner', lastAckedSeq: 0 },
    ]);
    expect(reconciled.readopted.map((l) => ({ id: l.id, epoch: l.epoch, state: l.state }))).toEqual([
      { id: l1.id, epoch: 2, state: 'waiting_owner' },
    ]);
    expect(reconciled.missing.map((l) => ({ id: l.id, state: l.state, errorCode: l.errorCode }))).toEqual([
      { id: l2.id, state: 'failed', errorCode: 'SESSION_MISSING' },
    ]);

    // Lapse runner-2 and advance past 30 min -> fails with RUNNER_LOST
    h.leases.markLapsedForRunner('runner-2');
    h.advance(LAPSE_WINDOW_MS);
    expect(h.leases.countUsedSlots(h.now()).byRunner.get('runner-2') ?? 0).toBe(0);
    const expired = h.leases.failExpiredLapsedLeases();
    expect(expired).toHaveLength(1);
    expect(expired[0]).toMatchObject({ id: l3.id, state: 'failed', errorCode: 'RUNNER_LOST' });
  });

  it('readopts matching offered leases whose accept reply was lost while leaving unmatched offered leases untouched', () => {
    h.seedRunAndSession('run-1', 'sess-accepted-lost');
    h.seedRunAndSession('run-2', 'sess-never-received');

    const acceptedLost = h.leases.enqueueLease({
      runId: 'run-1',
      sessionRowId: 'sess-accepted-lost',
      runnerId: 'runner-1',
      role: 'implementer',
      passKind: 'implement_piece',
      offer: sampleOffer(),
    });
    const neverReceived = h.leases.enqueueLease({
      runId: 'run-2',
      sessionRowId: 'sess-never-received',
      runnerId: 'runner-1',
      role: 'planner',
      passKind: 'planner_initial',
      offer: sampleOffer(),
    });

    // Give acceptedLost a prior decline so consecutiveDeclines === 1 and epoch === 2 on re-offer.
    const firstOffer = h.leases.markOffered(acceptedLost.id)!;
    h.leases.recordOfferDeclineOrTimeout(acceptedLost.id, firstOffer.epoch, 'CAPACITY_FULL');
    const secondOffer = h.leases.markOffered(acceptedLost.id)!;
    expect(secondOffer).toMatchObject({ state: 'offered', epoch: 2, consecutiveDeclines: 1 });

    const unreceivedOffer = h.leases.markOffered(neverReceived.id)!;
    expect(unreceivedOffer).toMatchObject({ state: 'offered', epoch: 1 });

    // Runner reconnects holding acceptedLost (its { accepted: true } reply was dropped),
    // and NOT holding neverReceived.
    const reconciled = h.leases.reconcileHeldSessions('runner-1', [
      {
        leaseId: acceptedLost.id,
        epoch: 2,
        sessionId: 'sess-accepted-lost',
        state: 'running',
        lastAckedSeq: 0,
      },
    ]);

    expect(reconciled.readopted).toHaveLength(1);
    expect(reconciled.readopted[0]).toMatchObject({
      id: acceptedLost.id,
      state: 'active',
      epoch: 3,
      acceptedAt: h.now(),
      consecutiveDeclines: 0,
    });
    expect(reconciled.missing).toEqual([]);

    // Unmatched offered lease stays offered and still times out normally.
    expect(h.leases.getLease(neverReceived.id)).toMatchObject({
      state: 'offered',
      epoch: 1,
      acceptedAt: null,
    });
    h.advance(OFFER_TIMEOUT_MS);
    expect(h.leases.listTimedOutOffers().map((l) => l.id)).toEqual([neverReceived.id]);
  });

  it('manages questions lifecycle, idempotency, offline answers, delivery tracking, session.events dedup, and tool audit', () => {
    h.seedRunAndSession('run-1', 'sess-1');
    const l1 = h.leases.enqueueLease({
      runId: 'run-1',
      sessionRowId: 'sess-1',
      runnerId: 'runner-1',
      role: 'planner',
      passKind: 'planner_initial',
      offer: sampleOffer(),
    });
    h.leases.markOffered(l1.id);
    h.leases.markAccepted(l1.id, 1);

    // askQuestion is idempotent on same questionId and moves lease to waiting_owner
    const q1 = h.leases.askQuestion({
      id: 'q-1',
      runId: 'run-1',
      leaseId: l1.id,
      sessionRowId: 'sess-1',
      question: 'Use option A with token ghu_123456789012345678901234567890?',
      choices: ['Option A', 'Option B'],
    });
    expect(q1.created).toBe(true);
    expect(q1.question.question).toContain('[REDACTED]');
    expect(q1.question.question).not.toContain('ghu_');
    expect(h.leases.getLease(l1.id)?.state).toBe('waiting_owner');
    expect(h.leases.listOpenQuestions('run-1')).toHaveLength(1);

    const dup = h.leases.askQuestion({
      id: 'q-1',
      runId: 'run-1',
      leaseId: l1.id,
      sessionRowId: 'sess-1',
      question: 'Different text',
    });
    expect(dup.created).toBe(false);

    // Blank answer throws INVALID_REQUEST; missing throws NOT_FOUND
    expect(() => h.leases.answerQuestion('run-1', 'q-1', '   ')).toThrowError(ApiFailure);
    expect(() => h.leases.answerQuestion('run-1', 'missing', 'Yes')).toThrowError(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );

    const answered = h.leases.answerQuestion('run-1', 'q-1', 'Option A');
    expect(answered.question.state).toBe('answered');
    expect(answered.question.delivered).toBe(false);
    expect(answered.lease.state).toBe('active');
    expect(h.leases.listUndeliveredAnswers(l1.id).map((q) => q.id)).toEqual(['q-1']);

    // Answering again throws ACTION_UNAVAILABLE
    expect(() => h.leases.answerQuestion('run-1', 'q-1', 'Option B')).toThrowError(
      expect.objectContaining({ code: 'ACTION_UNAVAILABLE' }),
    );

    expect(h.leases.markAnswerDelivered('q-1')).toBe(true);
    expect(h.leases.markAnswerDelivered('q-1')).toBe(false);
    expect(h.leases.listUndeliveredAnswers(l1.id)).toEqual([]);

    // processSessionEvents skips seq <= last_acked_seq and deduplicates within a batch
    const seen: number[] = [];
    const r1 = h.leases.processSessionEvents(
      l1.id,
      1,
      [
        { seq: 2, kind: 'status', payload: {}, occurredAt: '2026-12-14T00:00:02Z' },
        { seq: 1, kind: 'status', payload: {}, occurredAt: '2026-12-14T00:00:01Z' },
        { seq: 2, kind: 'status', payload: {}, occurredAt: '2026-12-14T00:00:02Z' },
      ],
      (ev) => seen.push(ev.seq),
    );
    expect(r1).toEqual({ ackedSeq: 2 });
    expect(seen).toEqual([1, 2]);

    // Replay of already-acked seqs is a complete no-op
    const r2 = h.leases.processSessionEvents(
      l1.id,
      1,
      [
        { seq: 1, kind: 'status', payload: {}, occurredAt: '2026-12-14T00:00:01Z' },
        { seq: 2, kind: 'status', payload: {}, occurredAt: '2026-12-14T00:00:02Z' },
      ],
      (ev) => seen.push(ev.seq),
    );
    expect(r2).toEqual({ ackedSeq: 2 });
    expect(seen).toEqual([1, 2]);

    // recordToolAudit writes metadata-only row to byoc_tool_audit
    h.leases.recordToolAudit({
      id: 'aud-1',
      runId: 'run-1',
      sessionRowId: 'sess-1',
      role: 'planner',
      serverId: 'srv-1',
      toolName: 'docs__search',
      outcome: 'ok',
      errorCode: null,
      durationMs: 45,
      requestBytes: 120,
      responseBytes: 800,
      occurredAt: h.now(),
    });
    expect(h.leases.listToolAuditForRun('run-1')).toHaveLength(1);
    expect(h.leases.listToolAuditForRun('run-1')[0]).toMatchObject({
      id: 'aud-1',
      toolName: 'docs__search',
      outcome: 'ok',
    });

    // updateSessionState -> completed
    const done = h.leases.updateSessionState(l1.id, 1, {
      state: 'ended',
      resultSha: 'c'.repeat(40),
    })!;
    expect(done.state).toBe('completed');
    expect(done.resultSha).toBe('c'.repeat(40));
  });

  it.each(['ended', 'timed_out'] as const)('keeps an unanswered resolver question blocking when the lease reports %s', (state) => {
    h.seedRunAndSession('run-1', 'sess-1', 'runner-1', 'resolver');
    const lease = h.leases.enqueueLease({
      runId: 'run-1', sessionRowId: 'sess-1', runnerId: 'runner-1',
      role: 'implementer', passKind: 'resolve_conflicts', offer: sampleOffer(),
    });
    h.leases.markOffered(lease.id);
    h.leases.markAccepted(lease.id, 1);
    h.leases.askQuestion({
      id: 'q-1', runId: 'run-1', leaseId: lease.id, sessionRowId: 'sess-1',
      question: 'Reject invalid rows or skip them?',
    });
    const done = h.leases.updateSessionState(lease.id, 1, { state, resultSha: 'a'.repeat(40) });
    expect(done).toMatchObject({ state: 'failed', errorCode: 'AGENT_QUESTION', errorCategory: 'validation' });
    expect(h.leases.listOpenQuestions('run-1')).toEqual([]);
  });

  it.each([
    ['fix_piece', 'ended', undefined, null],
    ['fix_piece', 'completed', 'invalid', null],
    ['fix_piece', 'completed', 'a'.repeat(40), 'a'.repeat(40)],
    ['planner_initial', 'ended', undefined, 'a'.repeat(40)],
  ] as const)('uses only an explicit terminal SHA for a fix, preserving planner progress (%s, %s, %s)', (
    passKind, state, resultSha, expected,
  ) => {
    const role = passKind === 'fix_piece' ? 'implementer' : 'planner';
    h.seedRunAndSession('run-1', 'sess-1', 'runner-1', role);
    const lease = h.leases.enqueueLease({
      runId: 'run-1', sessionRowId: 'sess-1', runnerId: 'runner-1', role, passKind, offer: sampleOffer(),
    });
    h.leases.markOffered(lease.id);
    h.leases.markAccepted(lease.id, 1);
    h.leases.updateSessionState(lease.id, 1, { state: 'running', resultSha: 'a'.repeat(40) });
    const done = h.leases.updateSessionState(lease.id, 1, { state, resultSha })!;
    expect(done.resultSha).toBe(expected);
    if (expected) expect(done.state).toBe('completed');
  });

  it('covers state-transition edge cases, failed/timed_out/intermediate session states, revokeRunnerLeases, and question validation guards', () => {
    h.seedRunAndSession('run-1', 'sess-1');
    h.seedRunAndSession('run-2', 'sess-2');
    h.seedRunAndSession('run-3', 'sess-3');

    const l1 = h.leases.enqueueLease({
      runId: 'run-1',
      sessionRowId: 'sess-1',
      runnerId: 'runner-1',
      role: 'planner',
      passKind: 'planner_initial',
      offer: sampleOffer(),
    });
    const l2 = h.leases.enqueueLease({
      runId: 'run-2',
      sessionRowId: 'sess-2',
      runnerId: 'runner-1',
      role: 'planner',
      passKind: 'planner_initial',
      offer: sampleOffer(),
    });
    const l3 = h.leases.enqueueLease({
      runId: 'run-3',
      sessionRowId: 'sess-3',
      runnerId: 'runner-2',
      role: 'planner',
      passKind: 'planner_initial',
      offer: sampleOffer(),
    });

    expect(h.leases.listLeasesForRun('run-1').map((l) => l.id)).toEqual([l1.id]);
    expect(h.leases.getActiveLeaseForSession('missing-sess')).toBeNull();
    expect(h.leases.getLease('missing-lease')).toBeNull();

    // Non-queued markOffered & stale decline/processSessionEvents/updateSessionState return null
    h.leases.markOffered(l1.id);
    expect(h.leases.markOffered(l1.id)).toBeNull();
    expect(h.leases.recordOfferDeclineOrTimeout(l1.id, 99, 'NO')).toBeNull();
    h.leases.markAccepted(l1.id, 1);
    expect(h.leases.processSessionEvents(l1.id, 99, [], () => {})).toBeNull();
    expect(h.leases.updateSessionState(l1.id, 99, { state: 'running' })).toBeNull();

    // Intermediate running & waiting_owner states, then timed_out with unrecognized errorCategory + long redacted note
    const running = h.leases.updateSessionState(l1.id, 1, { state: 'running' })!;
    expect(running.state).toBe('active');
    const waiting = h.leases.updateSessionState(l1.id, 1, { state: 'waiting_owner' })!;
    expect(waiting.state).toBe('waiting_owner');
    const timedOut = h.leases.updateSessionState(l1.id, 1, {
      state: 'timed_out',
      errorCode: '   ',
      errorCategory: 'not-a-category',
      errorNote: 'x'.repeat(2500),
    })!;
    expect(timedOut.state).toBe('failed');
    expect(timedOut.errorCode).toBe('SESSION_TIMEOUT');
    expect(timedOut.errorCategory).toBe('timeout');
    expect(timedOut.errorNote!.length).toBeLessThanOrEqual(2000);

    // Failed state with valid errorCategory and long errorCode gets clamped to 80 chars
    h.leases.markOffered(l2.id);
    h.leases.markAccepted(l2.id, 1);
    const failed = h.leases.updateSessionState(l2.id, 1, {
      state: 'failed',
      errorCode: 'E'.repeat(120),
      errorCategory: 'validation',
    })!;
    expect(failed.errorCode).toHaveLength(80);
    expect(failed.errorCategory).toBe('validation');

    // Empty revocations return []
    expect(h.leases.revokeRunLeases('run-1', 'DONE')).toEqual([]);
    expect(h.leases.revokeRunnerLeases('runner-1', 'UNPAIR')).toEqual([]);

    // Active question validation: blank question and cross-lease questionId collision throw INVALID_REQUEST
    h.leases.markOffered(l3.id);
    h.leases.markAccepted(l3.id, 1);
    expect(() => h.leases.askQuestion({
      id: 'q-blank',
      runId: 'run-3',
      leaseId: l3.id,
      sessionRowId: 'sess-3',
      question: '   ',
    })).toThrowError(expect.objectContaining({ code: 'INVALID_REQUEST' }));

    h.leases.askQuestion({
      id: 'q-shared',
      runId: 'run-3',
      leaseId: l3.id,
      sessionRowId: 'sess-3',
      question: 'First?',
      choices: ['  '],
    });
    expect(() => h.leases.askQuestion({
      id: 'q-shared',
      runId: 'run-2',
      leaseId: l2.id,
      sessionRowId: 'sess-2',
      question: 'Collision?',
    })).toThrowError(expect.objectContaining({ code: 'INVALID_REQUEST' }));

    // revokeRunnerLeases revokes l3 and cancels its open question
    const revokedR2 = h.leases.revokeRunnerLeases('runner-2', 'RUNNER_UNPAIRED');
    expect(revokedR2.map((l) => l.id)).toEqual([l3.id]);
    expect(h.leases.listOpenQuestions('run-3')).toEqual([]);
    expect(h.leases.countActiveLeasesForRunner('runner-2')).toBe(0);

    // Reconcile when runner has no active leases is a clean no-op
    expect(h.leases.reconcileHeldSessions('runner-2', [])).toEqual({ readopted: [], missing: [] });
  });
});
