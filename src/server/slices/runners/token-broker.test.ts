import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openCredentialVault, type CredentialVault, type Tokens } from '../identity/credentials.js';
import { createRunnerCopilotGrantStore, type RunnerCopilotGrantStore } from '../identity/runner-grants.js';
import { migrate } from '../../core/persistence/migrations.js';
import { openDatabase } from '../../core/persistence/open.js';
import {
  COPILOT_REFRESH_THRESHOLD_MS,
  createByocTokenBroker,
  TokenBrokerError,
  type ByocTokenBroker,
  type ReservePushBranchInput,
  type ValidatedLease,
} from './token-broker.js';

const keyMaterial = Buffer.alloc(32, 0x51);
const VALID_HEAD_SHA = 'a'.repeat(40);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface Harness {
  dir: string;
  db: SQLite.Database;
  vault: CredentialVault;
  grants: RunnerCopilotGrantStore;
  now: () => number;
  setNow: (value: number) => void;
  seedGrant: (runnerId: string, tokens: Tokens) => string;
  lent: Map<string, boolean>;
  rotated: string[];
  logs: { level: 'warn' | 'error'; message: string }[];
  reservedPushes: ReservePushBranchInput[];
  repoTokens: Tokens;
  makeLease: (overrides?: Partial<ValidatedLease>) => ValidatedLease;
  makeBroker: (fetcher?: typeof fetch, extra?: {
    readRepositoryToken?: (lease: ValidatedLease) => Promise<Tokens>;
    reservePushBranch?: (input: ReservePushBranchInput) => void | Promise<void>;
    onCopilotRotated?: (runnerId: string) => void | Promise<void>;
  }) => ByocTokenBroker;
}

function createHarness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'factory-token-broker-'));
  const db = openDatabase(join(dir, 'factory.sqlite'));
  migrate(db);
  db.exec(`
    INSERT INTO users (id) VALUES ('u1');
    INSERT INTO identities (id, user_id, provider, issuer, subject, display_name)
    VALUES ('id-1', 'u1', 'github', 'github.com', '42', 'Owner');
    INSERT INTO runners (
      id, user_id, public_key, name, platform, arch, version, protocol_version,
      state, is_default, metadata_revision, capacity, running_sessions, parked_sessions,
      link_path, connected_at, last_heartbeat_at, created_at, updated_at, unpaired_at
    ) VALUES
      ('runner-1', 'u1', 'pk-1', 'Box 1', 'linux', 'x64', '0.1.0', 1, 'paired', 1, 1, 2, 0, 0, NULL, NULL, NULL, 1000, 1000, NULL),
      ('runner-2', 'u1', 'pk-2', 'Box 2', 'linux', 'x64', '0.1.0', 1, 'paired', 0, 1, 2, 0, 0, NULL, NULL, NULL, 1000, 1000, NULL);
  `);
  const vault = openCredentialVault(join(dir, 'credentials.sqlite'), keyMaterial);
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const setNow = (value: number) => { clock = value; };
  const grants = createRunnerCopilotGrantStore(db, vault, now);
  const lent = new Map<string, boolean>();
  const rotated: string[] = [];
  const logs: { level: 'warn' | 'error'; message: string }[] = [];
  const reservedPushes: ReservePushBranchInput[] = [];
  const repoTokens: Tokens = {
    accessToken: 'ghu_repo_access_token_1',
    refreshToken: 'ghr_repo_secret_refresh_never_return',
    expiresAt: clock + 3_600_000,
  };

  const seedGrant = (runnerId: string, tokens: Tokens): string => {
    const upsert = grants.prepareUpsert({
      runnerId,
      userId: 'u1',
      identityId: 'id-1',
      hostId: 'github.com',
      registrationBinding: 'reg-byoc',
      tokens,
    });
    db.transaction(() => upsert.applyInTransaction(now())).immediate();
    upsert.cleanupAfterCommit();
    return grants.readGrant(runnerId)!.grantId;
  };

  const makeLease = (overrides: Partial<ValidatedLease> = {}): ValidatedLease => ({
    leaseId: 'lease-1',
    runId: 'run-1',
    epoch: 1,
    sessionId: 'sess-1',
    branchName: 'factory/issue-42-abcd1234',
    pushBranch: true,
    ...overrides,
  });

  const makeBroker: Harness['makeBroker'] = (fetcher, extra) => createByocTokenBroker({
    runnerGrants: grants,
    githubClientId: 'Iv1.testclient',
    readRepositoryToken: extra?.readRepositoryToken ?? (async () => repoTokens),
    reservePushBranch: extra?.reservePushBranch ?? ((input) => { reservedPushes.push(input); }),
    getCopilotTokenLent: (runnerId) => lent.get(runnerId) ?? false,
    setCopilotTokenLent: (runnerId, value) => { lent.set(runnerId, value); },
    onCopilotRotated: extra?.onCopilotRotated ?? ((runnerId) => { rotated.push(runnerId); }),
    onLog: (level, message) => { logs.push({ level, message }); },
    fetcher,
    now,
  });

  return {
    dir, db, vault, grants, now, setNow, seedGrant,
    lent, rotated, logs, reservedPushes, repoTokens, makeLease, makeBroker,
  };
}

async function expectBrokerError(promise: Promise<unknown>, code: TokenBrokerError['code']): Promise<TokenBrokerError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TokenBrokerError);
  expect((caught as TokenBrokerError).code).toBe(code);
  return caught as TokenBrokerError;
}

describe('createByocTokenBroker', () => {
  let h: Harness;

  beforeEach(() => {
    h = createHarness();
  });

  afterEach(() => {
    h.vault.close();
    h.db.close();
    rmSync(h.dir, { recursive: true, force: true });
  });

  it('returns existing Copilot access token without refreshing when >= 70 minutes remain', async () => {
    h.seedGrant('runner-1', {
      accessToken: 'ghu_existing_copilot_token',
      refreshToken: 'ghr_existing_refresh_token',
      expiresAt: h.now() + COPILOT_REFRESH_THRESHOLD_MS,
    });
    const fetcher = vi.fn<typeof fetch>();
    const broker = h.makeBroker(fetcher);

    const res = await broker.issueToken({
      runnerId: 'runner-1',
      lease: h.makeLease(),
      kind: 'copilot',
      purpose: 'initial',
    });

    expect(res).toEqual({ token: 'ghu_existing_copilot_token', expiresInSecs: 4_200 });
    expect(Object.keys(res).sort()).toEqual(['expiresInSecs', 'token']);
    expect(fetcher).not.toHaveBeenCalled();
    expect(h.rotated).toEqual([]);
    expect(h.lent.get('runner-1')).toBe(true);
  });

  it('refreshes Copilot token when < 70 minutes remain, persists rotated tokens, and invokes onCopilotRotated', async () => {
    h.seedGrant('runner-1', {
      accessToken: 'ghu_expiring_copilot_token',
      refreshToken: 'ghr_old_refresh_token',
      expiresAt: h.now() + 65 * 60_000,
    });

    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      expect(url).toBe('https://github.com/login/oauth/access_token');
      expect(init?.method).toBe('POST');
      expect(init?.redirect).toBe('error');
      const body = new URLSearchParams(String(init?.body));
      expect(body.get('client_id')).toBe('Iv1.testclient');
      expect(body.get('grant_type')).toBe('refresh_token');
      expect(body.get('refresh_token')).toBe('ghr_old_refresh_token');
      return jsonResponse({
        access_token: 'ghu_fresh_copilot_token',
        refresh_token: 'ghr_fresh_refresh_token',
        expires_in: 28_800,
        token_type: 'bearer',
      });
    });

    const broker = h.makeBroker(fetcher);
    const res = await broker.issueToken({
      runnerId: 'runner-1',
      lease: h.makeLease(),
      kind: 'copilot',
      purpose: 'refresh',
    });

    expect(res).toEqual({ token: 'ghu_fresh_copilot_token', expiresInSecs: 28_800 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(h.rotated).toEqual(['runner-1']);
    expect(h.lent.get('runner-1')).toBe(true);
    expect(h.grants.getState('runner-1')).toBe('active');
    expect(h.grants.readGrant('runner-1')?.tokens).toEqual({
      accessToken: 'ghu_fresh_copilot_token',
      refreshToken: 'ghr_fresh_refresh_token',
      expiresAt: h.now() + 28_800_000,
    });
  });

  it('Review Focus #2: serializes 3 concurrent issueToken(copilot) calls when 65 min remain into exactly 1 refresh POST', async () => {
    h.seedGrant('runner-1', {
      accessToken: 'ghu_stale_65m',
      refreshToken: 'ghr_single_use_refresh',
      expiresAt: h.now() + 65 * 60_000,
    });

    let releaseRefresh!: () => void;
    const gate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    let calls = 0;

    const fetcher = vi.fn<typeof fetch>(async () => {
      calls += 1;
      await gate;
      return jsonResponse({
        access_token: 'ghu_shared_fresh_token',
        refresh_token: 'ghr_shared_next_refresh',
        expires_in: 28_800,
        token_type: 'bearer',
      });
    });

    const broker = h.makeBroker(fetcher);
    const p1 = broker.issueToken({ runnerId: 'runner-1', lease: h.makeLease({ leaseId: 'l1' }), kind: 'copilot' });
    const p2 = broker.issueToken({ runnerId: 'runner-1', lease: h.makeLease({ leaseId: 'l2' }), kind: 'copilot' });
    const p3 = broker.issueToken({ runnerId: 'runner-1', lease: h.makeLease({ leaseId: 'l3' }), kind: 'copilot' });

    releaseRefresh();
    const results = await Promise.all([p1, p2, p3]);

    expect(calls).toBe(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    for (const result of results) {
      expect(result).toEqual({ token: 'ghu_shared_fresh_token', expiresInSecs: 28_800 });
    }
    expect(h.rotated).toEqual(['runner-1']);
    expect(h.grants.getState('runner-1')).toBe('active');
    expect(h.lent.get('runner-1')).toBe(true);
  });

  it('marks runner grant needs_reauth on GitHub OAuth auth rejection and never leaks tokens in errors or logs', async () => {
    h.seedGrant('runner-1', {
      accessToken: 'ghu_secret_access_canary',
      refreshToken: 'ghr_secret_refresh_canary',
      expiresAt: h.now() + 10 * 60_000,
    });

    const fetcher = vi.fn<typeof fetch>(async () => jsonResponse({
      error: 'bad_refresh_token',
      error_description: 'The refresh token passed is incorrect or expired: ghr_secret_refresh_canary',
    }, 200));

    const broker = h.makeBroker(fetcher);
    const err = await expectBrokerError(
      broker.issueToken({ runnerId: 'runner-1', lease: h.makeLease(), kind: 'copilot' }),
      'COPILOT_REAUTH_REQUIRED',
    );

    expect(h.grants.getState('runner-1')).toBe('needs_reauth');
    expect(err.message).not.toContain('ghr_secret_refresh_canary');
    expect(err.message).not.toContain('ghu_secret_access_canary');
    for (const log of h.logs) {
      expect(log.message).not.toContain('ghr_secret_refresh_canary');
      expect(log.message).not.toContain('ghu_secret_access_canary');
    }
  });

  it('does NOT mark needs_reauth on transient 5xx or network errors during Copilot refresh', async () => {
    h.seedGrant('runner-1', {
      accessToken: 'ghu_transient_access',
      refreshToken: 'ghr_transient_refresh',
      expiresAt: h.now() + 10 * 60_000,
    });

    const fetcher503 = vi.fn<typeof fetch>(async () => new Response('upstream unavailable', { status: 503 }));
    const broker1 = h.makeBroker(fetcher503);
    await expectBrokerError(
      broker1.issueToken({ runnerId: 'runner-1', lease: h.makeLease(), kind: 'copilot' }),
      'PROVIDER_ERROR',
    );
    expect(h.grants.getState('runner-1')).toBe('active');

    const fetcherNet = vi.fn<typeof fetch>(async () => { throw new Error('ECONNRESET ghr_transient_refresh'); });
    const broker2 = h.makeBroker(fetcherNet);
    const err = await expectBrokerError(
      broker2.issueToken({ runnerId: 'runner-1', lease: h.makeLease(), kind: 'copilot' }),
      'PROVIDER_ERROR',
    );
    expect(h.grants.getState('runner-1')).toBe('active');
    expect(err.message).not.toContain('ghr_transient_refresh');
  });

  it('refuses issueToken(repository, push) when pushBranch is false, branch mismatches, or headSha is invalid', async () => {
    const readRepo = vi.fn(async () => h.repoTokens);
    const broker = h.makeBroker(vi.fn(), { readRepositoryToken: readRepo });

    await expectBrokerError(
      broker.issueToken({
        runnerId: 'runner-1',
        lease: h.makeLease({ pushBranch: false }),
        kind: 'repository',
        purpose: 'push',
        branch: 'factory/issue-42-abcd1234',
        headSha: VALID_HEAD_SHA,
      }),
      'PUSH_NOT_ALLOWED',
    );

    await expectBrokerError(
      broker.issueToken({
        runnerId: 'runner-1',
        lease: h.makeLease({ branchName: 'factory/issue-42-abcd1234' }),
        kind: 'repository',
        purpose: 'push',
        branch: 'main',
        headSha: VALID_HEAD_SHA,
      }),
      'BRANCH_MISMATCH',
    );

    await expectBrokerError(
      broker.issueToken({
        runnerId: 'runner-1',
        lease: h.makeLease(),
        kind: 'repository',
        purpose: 'push',
        branch: 'factory/issue-42-abcd1234',
        headSha: 'not-a-sha',
      }),
      'INVALID_HEAD_SHA',
    );

    expect(h.reservedPushes).toEqual([]);
    expect(readRepo).not.toHaveBeenCalled();
  });

  it('reserves push_branch BEFORE issuing repository push token and never returns a refresh token', async () => {
    const order: string[] = [];
    const broker = h.makeBroker(vi.fn(), {
      reservePushBranch: (input) => {
        order.push('reserve');
        h.reservedPushes.push(input);
      },
      readRepositoryToken: async () => {
        order.push('readRepo');
        return h.repoTokens;
      },
    });

    const lease = h.makeLease();
    const res = await broker.issueToken({
      runnerId: 'runner-1',
      lease,
      kind: 'repository',
      purpose: 'push',
      branch: lease.branchName,
      headSha: VALID_HEAD_SHA,
    });

    expect(order).toEqual(['reserve', 'readRepo']);
    expect(h.reservedPushes).toEqual([{
      runId: 'run-1',
      leaseId: 'lease-1',
      branch: 'factory/issue-42-abcd1234',
      headSha: VALID_HEAD_SHA,
    }]);
    expect(res).toEqual({ token: 'ghu_repo_access_token_1', expiresInSecs: 3_600 });
    expect(Object.keys(res).sort()).toEqual(['expiresInSecs', 'token']);
    expect(JSON.stringify(res)).not.toContain('ghr_repo_secret_refresh_never_return');
  });

  it('issues repository clone token without reserving push_branch', async () => {
    const broker = h.makeBroker(vi.fn());
    const res = await broker.issueToken({
      runnerId: 'runner-1',
      lease: h.makeLease({ pushBranch: false }),
      kind: 'repository',
      purpose: 'clone',
    });

    expect(res).toEqual({ token: 'ghu_repo_access_token_1', expiresInSecs: 3_600 });
    expect(h.reservedPushes).toEqual([]);
  });

  it('rotateIfLent rotates once when copilot_token_lent is true, clears the flag, and skips when false', async () => {
    h.seedGrant('runner-1', {
      accessToken: 'ghu_lent_token',
      refreshToken: 'ghr_lent_refresh',
      expiresAt: h.now() + 20_000_000,
    });

    const fetcher = vi.fn<typeof fetch>(async () => jsonResponse({
      access_token: 'ghu_rotated_token',
      refresh_token: 'ghr_rotated_refresh',
      expires_in: 28_800,
      token_type: 'bearer',
    }));

    const broker = h.makeBroker(fetcher);

    // Not lent -> skip completely
    await broker.rotateIfLent('runner-1', 'idle');
    expect(fetcher).not.toHaveBeenCalled();
    expect(h.rotated).toEqual([]);

    // Mark lent -> rotates once and clears flag
    h.lent.set('runner-1', true);
    await broker.rotateIfLent('runner-1', 'idle');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(h.lent.get('runner-1')).toBe(false);
    expect(h.rotated).toEqual(['runner-1']);
    expect(h.grants.readGrant('runner-1')?.tokens.accessToken).toBe('ghu_rotated_token');

    // Second call skips because flag was cleared
    await broker.rotateIfLent('runner-1', 'run_stopped');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('serializes concurrent issueToken(copilot) refresh and rotateIfLent without racing refresh tokens', async () => {
    h.seedGrant('runner-1', {
      accessToken: 'ghu_initial_65m',
      refreshToken: 'ghr_chain_1',
      expiresAt: h.now() + 65 * 60_000,
    });
    h.lent.set('runner-1', true);

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const seenRefreshTokens: string[] = [];

    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const body = new URLSearchParams(String(init?.body));
      const rt = body.get('refresh_token')!;
      seenRefreshTokens.push(rt);
      if (rt === 'ghr_chain_1') {
        await firstGate;
        return jsonResponse({
          access_token: 'ghu_chain_2',
          refresh_token: 'ghr_chain_2',
          expires_in: 28_800,
          token_type: 'bearer',
        });
      }
      if (rt === 'ghr_chain_2') {
        return jsonResponse({
          access_token: 'ghu_chain_3',
          refresh_token: 'ghr_chain_3',
          expires_in: 28_800,
          token_type: 'bearer',
        });
      }
      throw new Error(`Unexpected refresh token: ${rt}`);
    });

    const broker = h.makeBroker(fetcher);
    const issuePromise = broker.issueToken({ runnerId: 'runner-1', lease: h.makeLease(), kind: 'copilot' });
    const rotatePromise = broker.rotateIfLent('runner-1', 'run_stopped');

    releaseFirst();
    const issued = await issuePromise;
    await rotatePromise;

    expect(issued.token).toBe('ghu_chain_2');
    // Strictly sequential single-use chain: never sent ghr_chain_1 twice!
    expect(seenRefreshTokens).toEqual(['ghr_chain_1', 'ghr_chain_2']);
    expect(h.grants.readGrant('runner-1')?.tokens.accessToken).toBe('ghu_chain_3');
    expect(h.lent.get('runner-1')).toBe(false);
    expect(h.grants.getState('runner-1')).toBe('active');
  });

  it('rotateIfLent awaits and rotates when copilot_token_lent starts false and issueToken(copilot) refresh is in flight', async () => {
    h.seedGrant('runner-1', {
      accessToken: 'ghu_idle_65m',
      refreshToken: 'ghr_idle_1',
      expiresAt: h.now() + 65 * 60_000,
    });
    expect(h.lent.get('runner-1') ?? false).toBe(false);

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const seenRefreshTokens: string[] = [];

    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const body = new URLSearchParams(String(init?.body));
      const rt = body.get('refresh_token')!;
      seenRefreshTokens.push(rt);
      if (rt === 'ghr_idle_1') {
        await firstGate;
        return jsonResponse({
          access_token: 'ghu_idle_2',
          refresh_token: 'ghr_idle_2',
          expires_in: 28_800,
          token_type: 'bearer',
        });
      }
      if (rt === 'ghr_idle_2') {
        return jsonResponse({
          access_token: 'ghu_idle_3',
          refresh_token: 'ghr_idle_3',
          expires_in: 28_800,
          token_type: 'bearer',
        });
      }
      throw new Error(`Unexpected refresh token: ${rt}`);
    });

    const broker = h.makeBroker(fetcher);
    const issuePromise = broker.issueToken({ runnerId: 'runner-1', lease: h.makeLease(), kind: 'copilot' });
    // Still lent === false while refresh HTTP POST is in flight
    expect(h.lent.get('runner-1') ?? false).toBe(false);
    const rotatePromise = broker.rotateIfLent('runner-1', 'run_stopped');

    releaseFirst();
    const issued = await issuePromise;
    await rotatePromise;

    expect(issued).toEqual({ token: 'ghu_idle_2', expiresInSecs: 28_800 });
    expect(seenRefreshTokens).toEqual(['ghr_idle_1', 'ghr_idle_2']);
    expect(h.grants.readGrant('runner-1')?.tokens.accessToken).toBe('ghu_idle_3');
    expect(h.lent.get('runner-1')).toBe(false);
    expect(h.rotated).toEqual(['runner-1', 'runner-1']);
    expect(h.grants.getState('runner-1')).toBe('active');

    // When the in-flight refresh fails while lent === false, rotateIfLent skips rotation after awaiting
    h.seedGrant('runner-2', {
      accessToken: 'ghu_idle_fail_65m',
      refreshToken: 'ghr_idle_fail_1',
      expiresAt: h.now() + 65 * 60_000,
    });
    let releaseFail!: () => void;
    const failGate = new Promise<void>((resolve) => { releaseFail = resolve; });
    const failingFetcher = vi.fn<typeof fetch>(async () => {
      await failGate;
      return new Response('unavailable', { status: 503 });
    });
    const failingBroker = h.makeBroker(failingFetcher);
    const failingIssue = failingBroker.issueToken({ runnerId: 'runner-2', lease: h.makeLease(), kind: 'copilot' });
    const concurrentRotate = failingBroker.rotateIfLent('runner-2', 'unpaired');
    releaseFail();
    await expectBrokerError(failingIssue, 'PROVIDER_ERROR');
    await concurrentRotate;
    expect(failingFetcher).toHaveBeenCalledTimes(1);
    expect(h.lent.get('runner-2') ?? false).toBe(false);
  });

  it('reuses a freshly refreshed token for concurrent waiters even when GitHub returns TTL < refreshThresholdMs', async () => {
    h.seedGrant('runner-1', {
      accessToken: 'ghu_short_ttl_old',
      refreshToken: 'ghr_short_ttl_1',
      expiresAt: h.now() + 65 * 60_000,
    });

    let releaseRefresh!: () => void;
    const gate = new Promise<void>((resolve) => { releaseRefresh = resolve; });

    const fetcher = vi.fn<typeof fetch>(async () => {
      await gate;
      return jsonResponse({
        access_token: 'ghu_short_ttl_fresh',
        refresh_token: 'ghr_short_ttl_2',
        expires_in: 1_800, // 30 min < 70 min refresh threshold
        token_type: 'bearer',
      });
    });

    const broker = h.makeBroker(fetcher);
    const p1 = broker.issueToken({ runnerId: 'runner-1', lease: h.makeLease({ leaseId: 'l1' }), kind: 'copilot' });
    const p2 = broker.issueToken({ runnerId: 'runner-1', lease: h.makeLease({ leaseId: 'l2' }), kind: 'copilot' });
    const p3 = broker.issueToken({ runnerId: 'runner-1', lease: h.makeLease({ leaseId: 'l3' }), kind: 'copilot' });

    releaseRefresh();
    const results = await Promise.all([p1, p2, p3]);

    expect(fetcher).toHaveBeenCalledTimes(1);
    for (const result of results) {
      expect(result).toEqual({ token: 'ghu_short_ttl_fresh', expiresInSecs: 1_800 });
    }
    expect(h.rotated).toEqual(['runner-1']);
    expect(h.lent.get('runner-1')).toBe(true);
    expect(h.grants.getState('runner-1')).toBe('active');
  });

  it('reuses an in-flight rotateIfLent result for concurrent issueToken(copilot) and deduplicates concurrent rotations', async () => {
    h.seedGrant('runner-1', {
      accessToken: 'ghu_old_lent',
      refreshToken: 'ghr_old_lent',
      expiresAt: h.now() + 20_000_000,
    });
    h.lent.set('runner-1', true);

    let releaseRotate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseRotate = resolve; });
    const fetcher = vi.fn<typeof fetch>(async () => {
      await gate;
      return jsonResponse({
        access_token: 'gho_rotated_reused',
        refresh_token: 'ghr_rotated_reused',
        expires_in: 14_400,
      });
    });

    const broker = h.makeBroker(fetcher);
    const r1 = broker.rotateIfLent('runner-1', 'lapsed');
    const r2 = broker.rotateIfLent('runner-1', 'run_stopped');
    const issue = broker.issueToken({ runnerId: 'runner-1', lease: h.makeLease(), kind: 'copilot' });

    releaseRotate();
    const [, , issued] = await Promise.all([r1, r2, issue]);

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(issued).toEqual({ token: 'gho_rotated_reused', expiresInSecs: 14_400 });
    // Because issueToken lent the freshly rotated token, lent flag must be true
    expect(h.lent.get('runner-1')).toBe(true);
  });

  it('validates purposes, missing grants, missing refresh tokens, and malformed GitHub refresh payloads', async () => {
    const brokerNoGrant = h.makeBroker(vi.fn());

    await expectBrokerError(
      brokerNoGrant.issueToken({ runnerId: 'runner-1', lease: h.makeLease(), kind: 'copilot', purpose: 'push' }),
      'INVALID_PURPOSE',
    );
    await expectBrokerError(
      brokerNoGrant.issueToken({ runnerId: 'runner-1', lease: h.makeLease(), kind: 'repository', purpose: 'initial' }),
      'INVALID_PURPOSE',
    );
    await expectBrokerError(
      brokerNoGrant.issueToken({ runnerId: 'runner-1', lease: h.makeLease(), kind: 'copilot' }),
      'COPILOT_REAUTH_REQUIRED',
    );

    // Grant without refresh token -> marks needs_reauth when refresh is needed
    h.seedGrant('runner-1', {
      accessToken: 'ghu_no_refresh',
      refreshToken: null,
      expiresAt: h.now() + 60_000,
    });
    await expectBrokerError(
      brokerNoGrant.issueToken({ runnerId: 'runner-1', lease: h.makeLease(), kind: 'copilot' }),
      'COPILOT_REAUTH_REQUIRED',
    );
    expect(h.grants.getState('runner-1')).toBe('needs_reauth');

    // Malformed / transient responses keep grant active; 400/401 OAuth error marks needs_reauth
    const badPayloads: { response: () => Response; code: TokenBrokerError['code']; expectReauth: boolean }[] = [
      { response: () => new Response('not-json', { status: 200 }), code: 'PROVIDER_ERROR', expectReauth: false },
      { response: () => jsonResponse(['not-an-object'], 200), code: 'PROVIDER_ERROR', expectReauth: false },
      { response: () => jsonResponse({ error: 'temporarily_unavailable' }, 400), code: 'PROVIDER_ERROR', expectReauth: false },
      { response: () => jsonResponse({ message: 'missing oauth error field' }, 401), code: 'PROVIDER_ERROR', expectReauth: false },
      { response: () => jsonResponse({ access_token: 'ghu_ok', token_type: 'mac', expires_in: 3600 }, 200), code: 'PROVIDER_ERROR', expectReauth: false },
      { response: () => jsonResponse({ access_token: 'bad_prefix', token_type: 'bearer', expires_in: 3600 }, 200), code: 'PROVIDER_ERROR', expectReauth: false },
      { response: () => jsonResponse({ access_token: 'ghu_ok', refresh_token: '', expires_in: 3600 }, 200), code: 'PROVIDER_ERROR', expectReauth: false },
      { response: () => jsonResponse({ access_token: 'ghu_ok', expires_in: 0 }, 200), code: 'PROVIDER_ERROR', expectReauth: false },
      { response: () => jsonResponse({ access_token: 'ghu_ok', expires_in: true }, 200), code: 'PROVIDER_ERROR', expectReauth: false },
      { response: () => jsonResponse({ error: 'custom_oauth_denied' }, 401), code: 'COPILOT_REAUTH_REQUIRED', expectReauth: true },
    ];

    for (const tc of badPayloads) {
      h.seedGrant('runner-1', {
        accessToken: 'ghu_payload_test',
        refreshToken: 'ghr_payload_test',
        expiresAt: h.now() + 60_000,
      });
      const broker = h.makeBroker(vi.fn<typeof fetch>(async () => tc.response()));
      await expectBrokerError(
        broker.issueToken({ runnerId: 'runner-1', lease: h.makeLease(), kind: 'copilot' }),
        tc.code,
      );
      expect(h.grants.getState('runner-1')).toBe(tc.expectReauth ? 'needs_reauth' : 'active');
    }
  });

  it('supports optional client_secret, retained refresh_token, omitted expires_in, GRANT_CHANGED, and failing onCopilotRotated', async () => {
    h.seedGrant('runner-1', {
      accessToken: 'ghu_old',
      refreshToken: 'ghr_keep_me',
      expiresAt: h.now() + 60_000,
    });

    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const body = new URLSearchParams(String(init?.body));
      expect(body.get('client_secret')).toBe('secret-xyz');
      return jsonResponse({ access_token: 'ghu_no_expiry' }, 200);
    });

    const broker = createByocTokenBroker({
      runnerGrants: h.grants,
      githubClientId: 'Iv1.testclient',
      githubClientSecret: 'secret-xyz',
      readRepositoryToken: async () => h.repoTokens,
      reservePushBranch: () => {},
      getCopilotTokenLent: (id) => h.lent.get(id) ?? false,
      setCopilotTokenLent: (id, value) => { h.lent.set(id, value); },
      onCopilotRotated: async () => { throw new Error('link offline'); },
      onLog: (level, message) => { h.logs.push({ level, message }); },
      fetcher,
      now: h.now,
    });

    const res = await broker.issueToken({ runnerId: 'runner-1', lease: h.makeLease(), kind: 'copilot' });
    expect(res).toEqual({ token: 'ghu_no_expiry', expiresInSecs: 3_600 });
    expect(h.grants.readGrant('runner-1')?.tokens).toEqual({
      accessToken: 'ghu_no_expiry',
      refreshToken: 'ghr_keep_me',
      expiresAt: null,
    });
    expect(h.logs.some((l) => l.level === 'warn' && l.message.includes('runner-1'))).toBe(true);

    // Concurrent grant change during refresh throws GRANT_CHANGED
    h.seedGrant('runner-2', {
      accessToken: 'ghu_r2_old',
      refreshToken: 'ghr_r2_old',
      expiresAt: h.now() + 60_000,
    });
    const racingBroker = h.makeBroker(vi.fn<typeof fetch>(async () => {
      const grant = h.grants.readGrant('runner-2')!;
      h.grants.markNeedsReauth('runner-2', grant.grantId);
      return jsonResponse({ access_token: 'ghu_r2_new', refresh_token: 'ghr_r2_new', expires_in: 7200 });
    }));
    await expectBrokerError(
      racingBroker.issueToken({ runnerId: 'runner-2', lease: h.makeLease(), kind: 'copilot' }),
      'GRANT_CHANGED',
    );
  });

  it('handles repository token edge cases (null expiry, empty token, expired token)', async () => {
    const brokerNullExpiry = h.makeBroker(vi.fn(), {
      readRepositoryToken: async () => ({ accessToken: 'ghu_non_expiring_repo', refreshToken: null, expiresAt: null }),
    });
    expect(await brokerNullExpiry.issueToken({
      runnerId: 'runner-1', lease: h.makeLease(), kind: 'repository',
    })).toEqual({ token: 'ghu_non_expiring_repo', expiresInSecs: 3_600 });

    const brokerEmpty = h.makeBroker(vi.fn(), {
      readRepositoryToken: async () => ({ accessToken: '', refreshToken: null, expiresAt: null }),
    });
    await expectBrokerError(
      brokerEmpty.issueToken({ runnerId: 'runner-1', lease: h.makeLease(), kind: 'repository' }),
      'PROVIDER_ERROR',
    );

    const brokerExpired = h.makeBroker(vi.fn(), {
      readRepositoryToken: async () => ({ accessToken: 'ghu_expired', refreshToken: null, expiresAt: h.now() - 1_000 }),
    });
    await expectBrokerError(
      brokerExpired.issueToken({ runnerId: 'runner-1', lease: h.makeLease(), kind: 'repository' }),
      'PROVIDER_ERROR',
    );
  });

  it('handles rotateIfLent edge cases: missing grant, auth rejection, transient failure, and concurrent grant change', async () => {
    // Missing/revoked grant clears lent flag without calling GitHub and releases the single-flight lock
    // so subsequent token issuance (before and after reauthorization) does not spin on a stale promise.
    const fetcher = vi.fn<typeof fetch>();
    const broker = h.makeBroker(fetcher);
    h.lent.set('runner-1', true);
    const missingRotate = broker.rotateIfLent('runner-1', 'unpaired');
    const issueDuringMissingRotate = broker.issueToken({ runnerId: 'runner-1', lease: h.makeLease(), kind: 'copilot' });
    await missingRotate;
    await expectBrokerError(issueDuringMissingRotate, 'COPILOT_REAUTH_REQUIRED');
    expect(fetcher).not.toHaveBeenCalled();
    expect(h.lent.get('runner-1')).toBe(false);

    // Reauthorize the runner on the same broker instance and verify token issuance succeeds immediately.
    h.seedGrant('runner-1', {
      accessToken: 'ghu_reauthed_after_missing_rotate',
      refreshToken: 'ghr_reauthed_after_missing_rotate',
      expiresAt: h.now() + 20_000_000,
    });
    const issuedAfterReauth = await broker.issueToken({
      runnerId: 'runner-1',
      lease: h.makeLease(),
      kind: 'copilot',
    });
    expect(issuedAfterReauth).toEqual({
      token: 'ghu_reauthed_after_missing_rotate',
      expiresInSecs: 20_000,
    });
    expect(h.lent.get('runner-1')).toBe(true);

    // Transient 500 error preserves lent flag and active state for future retry
    h.seedGrant('runner-1', {
      accessToken: 'ghu_rot_transient',
      refreshToken: 'ghr_rot_transient',
      expiresAt: h.now() + 20_000_000,
    });
    h.lent.set('runner-1', true);
    const broker500 = h.makeBroker(vi.fn<typeof fetch>(async () => new Response('err', { status: 500 })));
    await broker500.rotateIfLent('runner-1', 'idle');
    expect(h.grants.getState('runner-1')).toBe('active');
    expect(h.lent.get('runner-1')).toBe(true);

    // OAuth auth rejection marks needs_reauth and clears lent flag without throwing
    const brokerReject = h.makeBroker(vi.fn<typeof fetch>(async () => jsonResponse({ error: 'invalid_grant' }, 400)));
    await brokerReject.rotateIfLent('runner-1', 'lapsed');
    expect(h.grants.getState('runner-1')).toBe('needs_reauth');
    expect(h.lent.get('runner-1')).toBe(false);

    // Concurrent grant revocation during rotation clears lent flag and logs warning
    h.seedGrant('runner-1', {
      accessToken: 'ghu_rot_race',
      refreshToken: 'ghr_rot_race',
      expiresAt: h.now() + 20_000_000,
    });
    h.lent.set('runner-1', true);
    const brokerRace = h.makeBroker(vi.fn<typeof fetch>(async () => {
      const rev = h.grants.prepareRevoke('runner-1');
      h.db.transaction(() => rev.applyInTransaction(h.now())).immediate();
      rev.cleanupAfterCommit();
      return jsonResponse({ access_token: 'ghu_after_revoke', refresh_token: 'ghr_after_revoke', expires_in: 7200 });
    }));
    await brokerRace.rotateIfLent('runner-1', 'unpaired');
    expect(h.lent.get('runner-1')).toBe(false);
    expect(h.rotated).toEqual([]);

    // Concurrent issueToken falls back cleanly when an in-flight rotateIfLent fails transiently,
    // and broker works cleanly without optional onCopilotRotated callback
    h.seedGrant('runner-1', {
      accessToken: 'ghu_fallback_valid',
      refreshToken: 'ghr_fallback_refresh',
      expiresAt: h.now() + 20_000_000,
    });
    h.lent.set('runner-1', true);
    let releaseFail!: () => void;
    const failGate = new Promise<void>((resolve) => { releaseFail = resolve; });
    const minimalBroker = createByocTokenBroker({
      runnerGrants: h.grants,
      githubClientId: 'Iv1.testclient',
      readRepositoryToken: async () => h.repoTokens,
      reservePushBranch: () => {},
      getCopilotTokenLent: (id) => h.lent.get(id) ?? false,
      setCopilotTokenLent: (id, value) => { h.lent.set(id, value); },
      fetcher: vi.fn<typeof fetch>(async () => {
        await failGate;
        return new Response('down', { status: 502 });
      }),
      now: h.now,
    });
    const failingRotate = minimalBroker.rotateIfLent('runner-1', 'idle');
    const concurrentIssue = minimalBroker.issueToken({ runnerId: 'runner-1', lease: h.makeLease(), kind: 'copilot' });
    releaseFail();
    await failingRotate;
    expect(await concurrentIssue).toEqual({ token: 'ghu_fallback_valid', expiresInSecs: 20_000 });

    // Broker with omitted onCopilotRotated succeeds on refresh without throwing
    h.seedGrant('runner-2', {
      accessToken: 'ghu_min_old',
      refreshToken: 'ghr_min_old',
      expiresAt: h.now() + 60_000,
    });
    const noCallbackBroker = createByocTokenBroker({
      runnerGrants: h.grants,
      githubClientId: 'Iv1.testclient',
      readRepositoryToken: async () => h.repoTokens,
      reservePushBranch: () => {},
      getCopilotTokenLent: (id) => h.lent.get(id) ?? false,
      setCopilotTokenLent: (id, value) => { h.lent.set(id, value); },
      fetcher: vi.fn<typeof fetch>(async () => jsonResponse({
        access_token: 'ghu_min_new',
        refresh_token: 'ghr_min_new',
        expires_in: '7200',
      })),
      now: h.now,
    });
    expect(await noCallbackBroker.issueToken({ runnerId: 'runner-2', lease: h.makeLease(), kind: 'copilot' }))
      .toEqual({ token: 'ghu_min_new', expiresInSecs: 7_200 });
  });

  it('issues GitHub repository clone/push tokens from the runner rotating BYOC grant (ADR 0022) and rotates them on unpair', async () => {
    h.seedGrant('runner-1', {
      accessToken: 'ghu_runner_byoc_grant',
      refreshToken: 'ghr_runner_byoc_refresh',
      expiresAt: h.now() + 20_000_000,
    });
    const verifyAccess = vi.fn();
    const reservePushBranch = vi.fn();
    const fetcher = vi.fn<typeof fetch>(async () => jsonResponse({
      access_token: 'ghu_rotated_after_unpair',
      refresh_token: 'ghr_rotated_after_unpair',
      expires_in: 28_800,
    }));
    const broker = createByocTokenBroker({
      runnerGrants: h.grants,
      githubClientId: 'Iv1.testclient',
      verifyRepositoryAccess: verifyAccess,
      reservePushBranch,
      getCopilotTokenLent: (id) => h.lent.get(id) ?? false,
      setCopilotTokenLent: (id, value) => { h.lent.set(id, value); },
      fetcher,
      now: h.now,
    });

    const lease = h.makeLease();
    const pushToken = await broker.issueToken({
      runnerId: 'runner-1',
      lease,
      kind: 'repository',
      purpose: 'push',
      branch: lease.branchName,
      headSha: 'a'.repeat(40),
    });
    expect(verifyAccess).toHaveBeenCalledTimes(1);
    expect(reservePushBranch).toHaveBeenCalledTimes(1);
    expect(pushToken).toEqual({ token: 'ghu_runner_byoc_grant', expiresInSecs: 20_000 });
    expect(h.lent.get('runner-1')).toBe(true);

    // Unpairing / stopping rotates the runner grant, invalidating the repository token too.
    await broker.rotateIfLent('runner-1', 'unpaired');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(h.lent.get('runner-1')).toBe(false);
    expect(h.grants.readGrant('runner-1')?.tokens.accessToken).toBe('ghu_rotated_after_unpair');
  });
});
