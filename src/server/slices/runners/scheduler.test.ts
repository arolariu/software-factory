import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '../../core/persistence/migrations.js';
import { openDatabase } from '../../core/persistence/open.js';
import {
  createByocLeaseStore,
  LAPSE_WINDOW_MS,
  OFFER_TIMEOUT_MS,
  type ByocLeaseOfferPayload,
  type ByocLeaseRecord,
  type ByocLeaseStore,
} from './leases.js';
import { ONLINE_WINDOW_MS } from './protocol/protocol.js';
import { createByocScheduler, type ByocScheduler, type SchedulerRunnerInfo } from './scheduler.js';

function sampleOffer(): ByocLeaseOfferPayload {
  return {
    repoUrl: 'https://github.com/org/repo.git',
    defaultBranch: 'main',
    branchName: 'factory/issue-1-run1',
    baseSha: 'a'.repeat(40),
    expectedHeadSha: null,
    headMustExist: false,
    model: 'claude-sonnet-4.5',
    reasoningEffort: 'medium',
    instructions: 'Do work',
    prompt: 'Start',
    loadoutDigest: 'b'.repeat(64),
    author: { name: 'Factory', email: 'factory@example.com' },
    commitMessage: 'Work',
    pushBranch: true,
    timeoutSecs: 1800,
  };
}

interface Harness {
  dir: string;
  db: SQLite.Database;
  leases: ByocLeaseStore;
  runners: Map<string, SchedulerRunnerInfo>;
  connected: Set<string>;
  sentOffers: Array<{ leaseId: string; runnerId: string; epoch: number; stateInDbAtSend: string | undefined }>;
  changedLeases: ByocLeaseRecord[];
  lostEvents: Array<{ runId: string; runnerId: string; leaseIds: string[] }>;
  rotations: Array<{ runnerId: string; reason: string }>;
  accountLimit: number;
  now: () => number;
  advance: (ms: number) => void;
  scheduler: ByocScheduler;
  seedLease: (runId: string, sessionId: string, runnerId: string, role?: 'planner' | 'resolver') => ByocLeaseRecord;
}

function createHarness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'factory-byoc-sched-'));
  const db = openDatabase(join(dir, 'factory.sqlite'));
  migrate(db);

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

  const runners = new Map<string, SchedulerRunnerInfo>();
  const connected = new Set<string>();
  const addRunner = (id: string, key: string, capacity: number) => {
    db.prepare(`
      INSERT INTO runners (
        id, user_id, public_key, name, platform, arch, version, protocol_version,
        state, is_default, metadata_revision, capacity, running_sessions, parked_sessions,
        engine_available, copilot_token_lent, last_heartbeat_at, created_at, updated_at
      ) VALUES (?, 'u-owner', ?, ?, 'linux', 'x64', '0.2.0', 1,
        'paired', 0, 1, ?, 0, 0, 1, 0, ?, ?, ?)
    `).run(id, key, id, capacity, clock, clock, clock);
    runners.set(id, {
      id,
      state: 'paired',
      copilotGrantState: 'active',
      engineAvailable: true,
      capacity,
      lastHeartbeatAt: clock,
    });
    connected.add(id);
  };

  addRunner('runner-a', 'a'.repeat(64), 1);
  addRunner('runner-b', 'b'.repeat(64), 2);

  const leases = createByocLeaseStore(db, now);
  const sentOffers: Harness['sentOffers'] = [];
  const changedLeases: ByocLeaseRecord[] = [];
  const lostEvents: Harness['lostEvents'] = [];
  const rotations: Harness['rotations'] = [];

  const harness: Harness = {
    dir,
    db,
    leases,
    runners,
    connected,
    sentOffers,
    changedLeases,
    lostEvents,
    rotations,
    accountLimit: 3,
    now,
    advance,
    scheduler: null as unknown as ByocScheduler,
    seedLease(runId: string, sessionId: string, runnerId: string, role: 'planner' | 'resolver' = 'planner'): ByocLeaseRecord {
      const existing = db.prepare<[string], { id: string }>('SELECT id FROM runs WHERE id = ?').get(runId);
      if (!existing) {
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
            'owner', '42', ?, 1, 'Issue',
            'https://github.com/org/repo/issues/1', 'byoc', 'm-p', 'm-i', 'm-r',
            0, 'planning', ?, ?, ?, ?
          )
        `).run(runId, `issue-${runId}`, clock, clock, clock, runnerId);
      }
      db.prepare(`
        INSERT INTO run_sessions (
          id, run_id, piece_id, role, work_mode, model, active, created_at, updated_at
        ) VALUES (?, ?, NULL, ?, 'byoc', 'm-p', 1, ?, ?)
      `).run(sessionId, runId, role, clock, clock);
      return leases.enqueueLease({
        runId,
        sessionRowId: sessionId,
        runnerId,
        role,
        passKind: role === 'planner' ? 'planner_initial' : 'resolve_conflicts',
        offer: sampleOffer(),
      });
    },
  };

  harness.scheduler = createByocScheduler({
    leases,
    getAccountSessionLimit: () => harness.accountLimit,
    getRunner: (runnerId) => runners.get(runnerId),
    listRunners: () => [...runners.values()],
    isRunnerConnected: (runnerId) => connected.has(runnerId),
    sendOffer: (lease) => {
      const persisted = leases.getLease(lease.id);
      sentOffers.push({
        leaseId: lease.id,
        runnerId: lease.runnerId,
        epoch: lease.epoch,
        stateInDbAtSend: persisted?.state,
      });
      return true;
    },
    onLeaseChanged: (lease) => changedLeases.push(lease),
    onRunnerLost: (runId, runnerId, leaseIds) => lostEvents.push({ runId, runnerId, leaseIds }),
    onRotateCopilot: (runnerId, reason) => {
      rotations.push({ runnerId, reason });
    },
    now,
  });

  return harness;
}

describe('ByocScheduler', () => {
  let h: Harness;

  beforeEach(() => {
    h = createHarness();
  });

  afterEach(() => {
    h.db.close();
    rmSync(h.dir, { recursive: true, force: true });
  });

  it('enforces per-runner capacity and account_session_limit without blocking runner B when runner A is full, and persists offered BEFORE sendOffer', () => {
    // Runner A has capacity 1, Runner B has capacity 2, account limit = 3.
    const a1 = h.seedLease('run-a1', 'sess-a1', 'runner-a');
    h.advance(10);
    const a2 = h.seedLease('run-a2', 'sess-a2', 'runner-a');
    h.advance(10);
    const b1 = h.seedLease('run-b1', 'sess-b1', 'runner-b');
    h.advance(10);
    const b2 = h.seedLease('run-b2', 'sess-b2', 'runner-b');
    h.advance(10);
    const b3 = h.seedLease('run-b3', 'sess-b3', 'runner-b');

    h.scheduler.trigger();

    // a1 offered (A is now full 1/1); a2 stays queued; b1 & b2 offered (B is 2/2, account is 3/3); b3 stays queued
    expect(h.sentOffers.map((o) => ({ leaseId: o.leaseId, stateInDbAtSend: o.stateInDbAtSend }))).toEqual([
      { leaseId: a1.id, stateInDbAtSend: 'offered' },
      { leaseId: b1.id, stateInDbAtSend: 'offered' },
      { leaseId: b2.id, stateInDbAtSend: 'offered' },
    ]);
    expect(h.leases.getLease(a2.id)?.state).toBe('queued');
    expect(h.leases.getLease(b3.id)?.state).toBe('queued');

    // Raising Runner A capacity to 2 still respects account_session_limit = 3
    h.runners.get('runner-a')!.capacity = 2;
    h.scheduler.trigger();
    expect(h.sentOffers).toHaveLength(3);

    // Raising account_session_limit to 4 dispatches a2 immediately!
    h.accountLimit = 4;
    h.scheduler.trigger();
    expect(h.sentOffers.map((o) => o.leaseId)).toEqual([a1.id, b1.id, b2.id, a2.id]);
  });

  it('skips runners with engineAvailable=false, inactive Copilot grant, or offline without blocking eligible runners', () => {
    h.runners.get('runner-a')!.engineAvailable = false;
    const a1 = h.seedLease('run-a1', 'sess-a1', 'runner-a');
    const b1 = h.seedLease('run-b1', 'sess-b1', 'runner-b');

    h.scheduler.trigger();
    expect(h.sentOffers.map((o) => o.leaseId)).toEqual([b1.id]);
    expect(h.leases.getLease(a1.id)?.state).toBe('queued');

    // Enable engine on A, then revoke Copilot grant -> still skipped
    h.runners.get('runner-a')!.engineAvailable = true;
    h.runners.get('runner-a')!.copilotGrantState = 'needs_reauth';
    h.scheduler.trigger();
    expect(h.leases.getLease(a1.id)?.state).toBe('queued');

    // Restore Copilot grant -> now dispatched
    h.runners.get('runner-a')!.copilotGrantState = 'active';
    h.scheduler.trigger();
    expect(h.leases.getLease(a1.id)?.state).toBe('offered');
  });

  it('times out unanswered offers after 60s and fails after 3 consecutive timeouts or declines', () => {
    const l1 = h.seedLease('run-1', 'sess-1', 'runner-a');

    // Offer #1 (epoch 1)
    h.scheduler.trigger();
    expect(h.sentOffers.at(-1)).toMatchObject({ leaseId: l1.id, epoch: 1 });

    // Before 60s -> still offered
    h.advance(OFFER_TIMEOUT_MS - 1);
    h.scheduler.trigger();
    expect(h.sentOffers).toHaveLength(1);

    // At 60s -> timeout #1 -> re-offered at epoch 2
    h.advance(1);
    h.scheduler.trigger();
    expect(h.sentOffers.at(-1)).toMatchObject({ leaseId: l1.id, epoch: 2 });

    // Runner declines #2 -> re-offered at epoch 3
    h.scheduler.handleOfferResponse(l1.id, 2, { accepted: false, reason: 'ENGINE_UNAVAILABLE' });
    expect(h.sentOffers.at(-1)).toMatchObject({ leaseId: l1.id, epoch: 3 });

    // Runner declines #3 -> failed with ENGINE_UNAVAILABLE (no 4th offer!)
    h.scheduler.handleOfferResponse(l1.id, 3, { accepted: false, reason: 'ENGINE_UNAVAILABLE' });
    expect(h.sentOffers).toHaveLength(3);
    expect(h.leases.getLease(l1.id)).toMatchObject({
      state: 'failed',
      errorCode: 'ENGINE_UNAVAILABLE',
      consecutiveDeclines: 3,
    });
  });

  it('lapses active leases after 3 min without heartbeat and fails them with RUNNER_LOST + Copilot rotation after 30 min', () => {
    const l1 = h.seedLease('run-1', 'sess-1', 'runner-a');
    h.scheduler.trigger();
    h.scheduler.handleOfferResponse(l1.id, 1, { accepted: true });
    expect(h.leases.getLease(l1.id)?.state).toBe('active');

    // Still within 3 min window -> remains active
    h.advance(ONLINE_WINDOW_MS - 1);
    h.scheduler.trigger();
    expect(h.leases.getLease(l1.id)?.state).toBe('active');

    // At 3 min -> transitions to lapsed
    h.advance(1);
    h.scheduler.trigger();
    const lapsed = h.leases.getLease(l1.id)!;
    expect(lapsed.state).toBe('lapsed');
    expect(lapsed.lapseDeadlineAt).toBe(h.now() + LAPSE_WINDOW_MS);

    // After 30 min lapse window -> fails with RUNNER_LOST, notifies onRunnerLost, rotates Copilot grant
    h.advance(LAPSE_WINDOW_MS);
    h.scheduler.trigger();
    expect(h.leases.getLease(l1.id)).toMatchObject({
      state: 'failed',
      errorCode: 'RUNNER_LOST',
    });
    expect(h.lostEvents).toEqual([{ runId: 'run-1', runnerId: 'runner-a', leaseIds: [l1.id] }]);
    expect(h.rotations).toEqual([{ runnerId: 'runner-a', reason: 'lapsed' }]);
  });

  it('single-flight coalesces re-entrant trigger calls cleanly', () => {
    const l1 = h.seedLease('run-1', 'sess-1', 'runner-a');
    const l2 = h.seedLease('run-2', 'sess-2', 'runner-b');
    let depth = 0;
    let maxDepth = 0;
    const sendOffer = vi.fn((lease: ByocLeaseRecord) => {
      depth += 1;
      maxDepth = Math.max(maxDepth, depth);
      if (lease.id === l1.id) {
        // Re-entrant trigger during sendOffer must NOT nest!
        reentrantScheduler.trigger();
      }
      depth -= 1;
      return true;
    });
    const reentrantScheduler = createByocScheduler({
      leases: h.leases,
      getAccountSessionLimit: () => 3,
      getRunner: (id) => h.runners.get(id),
      listRunners: () => [...h.runners.values()],
      isRunnerConnected: (id) => h.connected.has(id),
      sendOffer,
      now: h.now,
    });

    reentrantScheduler.trigger();
    expect(maxDepth).toBe(1);
    expect(sendOffer).toHaveBeenCalledTimes(2);
    expect(h.leases.getLease(l2.id)?.state).toBe('offered');
  });

  it('groups multiple expired lapsed leases for the same run/runner and ignores stale offer responses', () => {
    const l1 = h.seedLease('run-multi', 'sess-m1', 'runner-b', 'planner');
    const l2 = h.seedLease('run-multi', 'sess-m2', 'runner-b', 'resolver');
    h.scheduler.trigger();
    h.scheduler.handleOfferResponse(l1.id, 1, { accepted: true });
    h.scheduler.handleOfferResponse(l2.id, 1, { accepted: true });

    // Stale/duplicate offer responses are clean no-ops
    h.scheduler.handleOfferResponse(l1.id, 99, { accepted: true });
    h.scheduler.handleOfferResponse(l1.id, 99, { accepted: false, reason: 'NO' });

    // Lapse both on runner-b and expire after 30 min -> grouped into one onRunnerLost call
    h.advance(ONLINE_WINDOW_MS);
    h.scheduler.trigger();
    h.advance(LAPSE_WINDOW_MS);
    h.scheduler.trigger();
    expect(h.lostEvents).toEqual([{ runId: 'run-multi', runnerId: 'runner-b', leaseIds: [l1.id, l2.id].sort() }]);
    expect(h.rotations).toEqual([{ runnerId: 'runner-b', reason: 'lapsed' }]);
  });

  it('handles default clock and concurrent lease state transitions during sweep and dispatch', () => {
    const l1 = h.seedLease('run-race-1', 'sess-race-1', 'runner-a');
    const l2 = h.seedLease('run-race-2', 'sess-race-2', 'runner-b');
    const sendOffer = vi.fn(() => true);
    const raceScheduler = createByocScheduler({
      leases: {
        ...h.leases,
        listTimedOutOffers: () => [l1],
        recordOfferDeclineOrTimeout: () => null,
        markOffered: () => null,
      },
      getAccountSessionLimit: () => 3,
      getRunner: (id) => ({
        ...h.runners.get(id)!,
        lastHeartbeatAt: Date.now(),
      }),
      listRunners: () => [],
      isRunnerConnected: (id) => h.connected.has(id),
      sendOffer,
    });
    raceScheduler.trigger();
    expect(sendOffer).not.toHaveBeenCalled();
    expect(h.leases.getLease(l2.id)?.state).toBe('queued');
  });

  it('leaves lease queued on CAPACITY_FULL without immediate redispatch so handoff does not exhaust attempts', () => {
    const l1 = h.seedLease('run-cap', 'sess-cap', 'runner-a');

    h.scheduler.trigger();
    expect(h.sentOffers).toHaveLength(1);
    expect(h.sentOffers[0]).toMatchObject({ leaseId: l1.id, epoch: 1 });

    // Runner declines with CAPACITY_FULL while finishing teardown of the prior session.
    h.scheduler.handleOfferResponse(l1.id, 1, { accepted: false, reason: 'CAPACITY_FULL' });
    expect(h.sentOffers).toHaveLength(1);
    expect(h.leases.getLease(l1.id)).toMatchObject({
      state: 'queued',
      consecutiveDeclines: 1,
    });

    // A later scheduler pass (heartbeat / safety tick) dispatches attempt #2 cleanly.
    h.scheduler.trigger();
    expect(h.sentOffers).toHaveLength(2);
    expect(h.sentOffers[1]).toMatchObject({ leaseId: l1.id, epoch: 2 });
  });
});
