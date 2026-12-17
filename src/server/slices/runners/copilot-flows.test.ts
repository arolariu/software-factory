import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../../core/security/digest.js';
import { ApiFailure } from '../../core/http/problems.js';
import { openCredentialVault, type CredentialVault, type Tokens } from '../identity/credentials.js';
import { githubDeviceApproval, type createGitHubDeviceFlow } from '../identity/device-flow.js';
import { createSetupStore, sessionHash, type SetupStore } from '../settings/setup.js';
import { migrate } from '../../core/persistence/migrations.js';
import { openDatabase } from '../../core/persistence/open.js';
import { createByocStore, type ByocStore, type RunnerRecord } from './store/store.js';
import { createRunnerCopilotFlows } from './copilot-flows.js';

const keyMaterial = Buffer.alloc(32, 0x33);
const owner = { id: 'u-owner' };
const otherUser = { id: 'u-other' };

interface Harness {
  dir: string;
  db: SQLite.Database;
  vault: CredentialVault;
  store: ByocStore;
  setup: SetupStore;
  now: () => number;
  advance: (ms: number) => void;
  claimRunner: (publicKey?: string) => RunnerRecord;
}

function createHarness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'factory-byoc-copilot-'));
  const db = openDatabase(join(dir, 'factory.sqlite'));
  migrate(db);
  db.exec(`
    INSERT INTO users (id) VALUES ('u-owner'), ('u-other');
    INSERT INTO identities (id, user_id, provider, issuer, subject, display_name)
    VALUES ('ident-owner', 'u-owner', 'github', 'github.com', '42', 'Owner');
    INSERT INTO management_owner (singleton, provider, host, subject, registration_id)
    VALUES (1, 'github', 'github.com', '42', 'reg-binding-1');
  `);
  const vault = openCredentialVault(join(dir, 'credentials.sqlite'), keyMaterial);
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const advance = (ms: number) => { clock += ms; };
  const store = createByocStore(db, vault, now);
  const setup = createSetupStore(db, now);

  const claimRunner = (publicKey = 'runner-pub-1'): RunnerRecord => {
    const secretHash = sha256Hex(`secret-${publicKey}`);
    store.createPairing(owner.id, secretHash, now() + 600_000);
    const res = store.claimPairing({
      secretHash,
      publicKey,
      name: 'Build Box',
      platform: 'linux',
      arch: 'x64',
      version: '0.1.0',
      protocolVersion: 1,
    });
    if (res.kind !== 'claimed') throw new Error(`Expected claimed, got ${res.kind}`);
    return res.runner;
  };

  return { dir, db, vault, store, setup, now, advance, claimRunner };
}

describe('createRunnerCopilotFlows', () => {
  let h: Harness;

  beforeEach(() => {
    h = createHarness();
  });

  afterEach(() => {
    h.vault.close();
    h.db.close();
    rmSync(h.dir, { recursive: true, force: true });
  });

  it('completes start -> poll (pending, slow_down, authorized) -> complete without touching delegated_grants', async () => {
    const runner = h.claimRunner();
    const tokens: Tokens = {
      accessToken: 'ghu_runner_secret_token_1',
      refreshToken: 'ghr_runner_refresh_1',
      expiresAt: h.now() + 3_600_000,
    };

    const pollQueue = [
      { kind: 'pending' as const },
      { kind: 'slow_down' as const },
      { kind: 'authorized' as const, tokens },
    ];
    const device: ReturnType<typeof createGitHubDeviceFlow> = {
      start: vi.fn(async () => ({
        deviceCode: 'dev-code-secret-1',
        userCode: 'ABCD-1234',
        expiresAt: h.now() + 900_000,
        intervalMs: 5_000,
      })),
      poll: vi.fn(async () => pollQueue.shift()!),
    };
    const verifyIdentity = vi.fn(async () => ({ subject: '42' }));
    const onPaired = vi.fn();

    const flows = createRunnerCopilotFlows({
      store: h.store,
      setup: h.setup,
      githubClientId: 'Iv1.client123',
      registrationBinding: 'reg-binding-1',
      device,
      verifyIdentity,
      resolveIdentityId: (userId, host, subject) =>
        userId === owner.id && host === 'github.com' && subject === '42' ? 'ident-owner' : null,
      now: h.now,
      onPaired,
    });

    const started = await flows.start(owner, 'sess-1', runner.id);
    expect(started).toEqual({
      flowId: expect.any(String),
      expiresAt: h.now() + 900_000,
      browserInstructions: { url: githubDeviceApproval, userCode: 'ABCD-1234' },
    });

    // Duplicate start while active -> AUTH_FLOW_ACTIVE
    await expect(flows.start(owner, 'sess-1', runner.id)).rejects.toMatchObject({ code: 'AUTH_FLOW_ACTIVE' });

    // Wrong session cannot read status or complete
    expect(() => flows.status(owner, 'sess-other', runner.id, started.flowId)).toThrowError(ApiFailure);
    expect(() => flows.complete(owner, 'sess-other', runner.id, started.flowId)).toThrowError(ApiFailure);

    // Status is pending; completing while pending throws AUTH_FLOW_NOT_READY
    expect(flows.status(owner, 'sess-1', runner.id, started.flowId)).toEqual({ state: 'pending' });
    expect(() => flows.complete(owner, 'sess-1', runner.id, started.flowId)).toThrowError(ApiFailure);

    // Not due yet -> pollNext is a no-op
    await flows.pollNext();
    expect(device.poll).not.toHaveBeenCalled();

    // Advance 5s -> pending -> bumps nextPoll by 5s
    h.advance(5_000);
    await flows.pollNext();
    expect(device.poll).toHaveBeenCalledTimes(1);
    expect(flows.status(owner, 'sess-1', runner.id, started.flowId)).toEqual({ state: 'pending' });

    // Advance 5s -> slow_down -> bumps interval to 10s
    h.advance(5_000);
    await flows.pollNext();
    expect(device.poll).toHaveBeenCalledTimes(2);
    h.advance(5_000);
    await flows.pollNext();
    expect(device.poll).toHaveBeenCalledTimes(2); // not due yet because slow_down added +5s

    // Advance another 5s (total 10s) -> authorized -> verifyIdentity -> ready
    h.advance(5_000);
    await flows.pollNext();
    expect(device.poll).toHaveBeenCalledTimes(3);
    expect(verifyIdentity).toHaveBeenCalledWith(tokens);
    expect(flows.status(owner, 'sess-1', runner.id, started.flowId)).toEqual({ state: 'ready' });

    // Complete -> updates runner_copilot_grants, flips runner to paired, invokes onPaired, leaves delegated_grants untouched
    const paired = flows.complete(owner, 'sess-1', runner.id, started.flowId);
    expect(paired.state).toBe('paired');
    expect(paired.copilotGrantState).toBe('active');
    expect(onPaired).toHaveBeenCalledWith(paired);
    expect(flows.status(owner, 'sess-1', runner.id, started.flowId)).toEqual({ state: 'complete' });

    const delegatedCount = h.db.prepare<[], { c: number }>('SELECT count(*) AS c FROM delegated_grants').get()!.c;
    expect(delegatedCount).toBe(0);
    const runnerGrant = h.db.prepare<[string], { state: string; credential_ref: string | null }>(
      'SELECT state, credential_ref FROM runner_copilot_grants WHERE runner_id = ?',
    ).get(runner.id);
    expect(runnerGrant?.state).toBe('active');
    expect(runnerGrant?.credential_ref).toBeTruthy();
  });

  it('rejects missing/unpaired runners, owner mismatch during poll and complete, and handles cancel/expired/denied/rate-limit', async () => {
    const runner = h.claimRunner('pub-2');
    const tokens: Tokens = {
      accessToken: 'ghu_other_user',
      refreshToken: 'ghr_other_user',
      expiresAt: h.now() + 3_600_000,
    };

    let pollResult:
      | { kind: 'pending' | 'slow_down' | 'expired' | 'denied' }
      | { kind: 'authorized'; tokens: Tokens } = { kind: 'authorized', tokens };
    let pollThrows: unknown = null;
    let verifiedSubject = '999'; // NOT owner subject '42'

    const device: ReturnType<typeof createGitHubDeviceFlow> = {
      start: vi.fn(async () => ({
        deviceCode: 'dev-code-2',
        userCode: 'WXYZ-9876',
        expiresAt: h.now() + 60_000,
        intervalMs: 5_000,
      })),
      poll: vi.fn(async () => {
        if (pollThrows) throw pollThrows;
        return pollResult;
      }),
    };

    const logs: string[] = [];
    const rotated: string[] = [];
    const bgTasks: Promise<void>[] = [];
    const fetcher: typeof fetch = async (_input, init) => {
      const body = init?.body instanceof URLSearchParams ? init.body : null;
      const rt = body?.get('refresh_token');
      if (rt) rotated.push(rt);
      return new Response(JSON.stringify({ access_token: 'ghu_rot' }), { status: 200 });
    };
    const flows = createRunnerCopilotFlows({
      store: h.store,
      setup: h.setup,
      githubClientId: 'Iv1.client123',
      registrationBinding: 'reg-binding-1',
      device,
      verifyIdentity: async () => ({ subject: verifiedSubject }),
      resolveIdentityId: () => 'ident-owner',
      fetcher,
      now: h.now,
      onBackground: (p) => { bgTasks.push(p); },
      onLog: (_lvl, msg) => logs.push(msg),
    });

    // Unknown runner / wrong owner -> NOT_FOUND
    await expect(flows.start(owner, 'sess-1', 'nonexistent')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(flows.start(otherUser, 'sess-1', runner.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // Owner mismatch during poll -> marks flow failed AND rotates issued token
    const mismatchFlow = await flows.start(owner, 'sess-1', runner.id);
    h.advance(5_000);
    await flows.pollNext();
    await Promise.allSettled(bgTasks);
    expect(flows.status(owner, 'sess-1', runner.id, mismatchFlow.flowId)).toEqual({ state: 'failed' });
    expect(rotated).toEqual(['ghr_other_user']);

    // Owner mismatch detected at complete() (e.g., ready flow with non-owner identity) -> marks failed, rotates token, throws ACCESS_DENIED
    const { flow: directFlow } = h.store.createCopilotFlow({
      id: '11111111-1111-4111-8111-111111111111',
      runnerId: runner.id,
      userId: owner.id,
      sessionHash: sessionHash('sess-1'),
      expiresAt: h.now() + 60_000,
      nextPoll: h.now() + 5_000,
      intervalMs: 5_000,
      secret: { userCode: 'AAAA-BBBB', deviceCode: 'dc-direct' },
    });
    h.store.markCopilotFlowReady(directFlow.id, {
      userCode: 'AAAA-BBBB',
      tokens,
      identity: { subject: '999', host: 'github.com' },
    });
    expect(() => flows.complete(owner, 'sess-1', runner.id, directFlow.id)).toThrowError(
      expect.objectContaining({ code: 'ACCESS_DENIED' }),
    );
    await Promise.allSettled(bgTasks);
    expect(flows.status(owner, 'sess-1', runner.id, directFlow.id)).toEqual({ state: 'failed' });
    expect(rotated).toEqual(['ghr_other_user', 'ghr_other_user']);

    // Denied -> failed
    pollResult = { kind: 'denied' };
    const deniedFlow = await flows.start(owner, 'sess-1', runner.id);
    h.advance(5_000);
    await flows.pollNext();
    expect(flows.status(owner, 'sess-1', runner.id, deniedFlow.flowId)).toEqual({ state: 'failed' });

    // Expired from GitHub -> expired
    pollResult = { kind: 'expired' };
    const expFlow = await flows.start(owner, 'sess-1', runner.id);
    h.advance(5_000);
    await flows.pollNext();
    expect(flows.status(owner, 'sess-1', runner.id, expFlow.flowId)).toEqual({ state: 'expired' });

    // Rate limit during poll -> backs off without failing; unexpected error -> marks failed without logging tokens
    pollThrows = new ApiFailure('RATE_LIMITED');
    const rlFlow = await flows.start(owner, 'sess-1', runner.id);
    h.advance(5_000);
    await flows.pollNext();
    expect(flows.status(owner, 'sess-1', runner.id, rlFlow.flowId)).toEqual({ state: 'pending' });
    pollThrows = new Error('network boom ghu_other_user');
    h.advance(10_000);
    await flows.pollNext();
    expect(flows.status(owner, 'sess-1', runner.id, rlFlow.flowId)).toEqual({ state: 'failed' });
    expect(logs.join('\n')).not.toContain('ghu_other_user');
    pollThrows = null;

    // Cancel flow
    const cancelFlow = await flows.start(owner, 'sess-1', runner.id);
    expect(() => flows.cancel(owner, 'wrong-sess', runner.id, cancelFlow.flowId)).toThrowError(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    flows.cancel(owner, 'sess-1', runner.id, cancelFlow.flowId);
    expect(flows.status(owner, 'sess-1', runner.id, cancelFlow.flowId)).toEqual({ state: 'cancelled' });

    // ApiFailure during poll (non-RATE_LIMITED) logs code and marks failed
    pollThrows = new ApiFailure('PROVIDER_ERROR');
    const apiErrFlow = await flows.start(owner, 'sess-1', runner.id);
    h.advance(5_000);
    await flows.pollNext();
    expect(flows.status(owner, 'sess-1', runner.id, apiErrFlow.flowId)).toEqual({ state: 'failed' });
    expect(logs.at(-1)).toContain('PROVIDER_ERROR');
    pollThrows = null;

    // Missing vault secret during complete -> AUTH_FLOW_NOT_READY
    const { flow: missingSecretFlow } = h.store.createCopilotFlow({
      id: '22222222-2222-4222-8222-222222222222',
      runnerId: runner.id,
      userId: owner.id,
      sessionHash: sessionHash('sess-1'),
      expiresAt: h.now() + 60_000,
      nextPoll: h.now() + 5_000,
      intervalMs: 5_000,
      secret: { userCode: 'CCCC-DDDD', deviceCode: 'dc-miss' },
    });
    h.store.markCopilotFlowReady(missingSecretFlow.id, {
      userCode: 'CCCC-DDDD',
      tokens,
      identity: { subject: '42', host: 'github.com' },
    });
    const credRef = h.store.getCopilotFlow(owner.id, runner.id, missingSecretFlow.id)!.credentialRef!;
    h.vault.delete(credRef);
    expect(() => flows.complete(owner, 'sess-1', runner.id, missingSecretFlow.id)).toThrowError(
      expect.objectContaining({ code: 'AUTH_FLOW_NOT_READY' }),
    );
    flows.cancel(owner, 'sess-1', runner.id, missingSecretFlow.id);

    // Unresolvable identityId during complete -> marks failed, rotates token, and throws ACCESS_DENIED
    const noIdentFlows = createRunnerCopilotFlows({
      store: h.store,
      setup: h.setup,
      githubClientId: 'Iv1.client123',
      registrationBinding: 'reg-binding-1',
      device,
      verifyIdentity: async () => ({ subject: '42' }),
      resolveIdentityId: () => null,
      fetcher,
      onBackground: (p) => { bgTasks.push(p); },
    });
    const { flow: noIdentFlow } = h.store.createCopilotFlow({
      id: '33333333-3333-4333-8333-333333333333',
      runnerId: runner.id,
      userId: owner.id,
      sessionHash: sessionHash('sess-1'),
      expiresAt: Date.now() + 60_000,
      nextPoll: Date.now() + 5_000,
      intervalMs: 5_000,
      secret: { userCode: 'EEEE-FFFF', deviceCode: 'dc-noident' },
    });
    h.store.markCopilotFlowReady(noIdentFlow.id, {
      userCode: 'EEEE-FFFF',
      tokens,
      identity: { subject: '42', host: 'github.com' },
    });
    expect(() => noIdentFlows.complete(owner, 'sess-1', runner.id, noIdentFlow.id)).toThrowError(
      expect.objectContaining({ code: 'ACCESS_DENIED' }),
    );
    await Promise.allSettled(bgTasks);
    expect(noIdentFlows.status(owner, 'sess-1', runner.id, noIdentFlow.id)).toEqual({ state: 'failed' });
    expect(rotated).toEqual(['ghr_other_user', 'ghr_other_user', 'ghr_other_user']);

    // Unpaired runner -> ACTION_UNAVAILABLE
    h.store.unpairRunner(runner.id, owner.id);
    await expect(flows.start(owner, 'sess-1', runner.id)).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  });

  it('rejects active paired-runner grants, allows needs_reauth, and lets another session replace an inaccessible active flow', async () => {
    const runner = h.claimRunner('pub-3');
    let codeSeq = 0;
    const tokens1: Tokens = { accessToken: 'ghu_paired_1', refreshToken: 'ghr_paired_1', expiresAt: h.now() + 3_600_000 };
    const tokens2: Tokens = { accessToken: 'ghu_reauth_2', refreshToken: 'ghr_reauth_2', expiresAt: h.now() + 3_600_000 };
    let nextTokens = tokens1;

    const device: ReturnType<typeof createGitHubDeviceFlow> = {
      start: vi.fn(async () => {
        codeSeq += 1;
        return {
          deviceCode: `dev-code-seq-${codeSeq}`,
          userCode: `CODE-000${codeSeq}`,
          expiresAt: h.now() + 900_000,
          intervalMs: 5_000,
        };
      }),
      poll: vi.fn(async () => ({ kind: 'authorized' as const, tokens: nextTokens })),
    };

    const flows = createRunnerCopilotFlows({
      store: h.store,
      setup: h.setup,
      githubClientId: 'Iv1.client123',
      registrationBinding: 'reg-binding-1',
      device,
      verifyIdentity: async () => ({ subject: '42' }),
      resolveIdentityId: () => 'ident-owner',
      now: h.now,
    });

    // Session 1 starts a flow
    const flow1 = await flows.start(owner, 'sess-1', runner.id);
    expect(flow1.browserInstructions.userCode).toBe('CODE-0001');

    // Same session is still blocked with AUTH_FLOW_ACTIVE
    await expect(flows.start(owner, 'sess-1', runner.id)).rejects.toMatchObject({ code: 'AUTH_FLOW_ACTIVE' });

    // A different session replaces the inaccessible flow without exposing the prior userCode
    const flow2 = await flows.start(owner, 'sess-2', runner.id);
    expect(flow2.flowId).not.toBe(flow1.flowId);
    expect(flow2.browserInstructions.userCode).toBe('CODE-0002');
    expect(flows.status(owner, 'sess-1', runner.id, flow1.flowId)).toEqual({ state: 'cancelled' });

    // Complete flow2 -> runner is now paired with active grant
    h.advance(5_000);
    await flows.pollNext();
    const paired = flows.complete(owner, 'sess-2', runner.id, flow2.flowId);
    expect(paired.state).toBe('paired');
    expect(paired.copilotGrantState).toBe('active');

    // Starting another flow while grant is active throws ACTION_UNAVAILABLE without calling device.start
    const startCallsBefore = vi.mocked(device.start).mock.calls.length;
    await expect(flows.start(owner, 'sess-2', runner.id)).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
    expect(vi.mocked(device.start).mock.calls.length).toBe(startCallsBefore);

    // Once grant transitions to needs_reauth, starting a new flow is allowed
    h.db.prepare("UPDATE runner_copilot_grants SET state = 'needs_reauth' WHERE runner_id = ?").run(runner.id);
    nextTokens = tokens2;
    const reauthFlow = await flows.start(owner, 'sess-2', runner.id);
    h.advance(5_000);
    await flows.pollNext();
    const reauthed = flows.complete(owner, 'sess-2', runner.id, reauthFlow.flowId);
    expect(reauthed.state).toBe('paired');
    expect(reauthed.copilotGrantState).toBe('active');
  });

  it('checkpoints issued tokens before verifyIdentity so RATE_LIMITED retries verification without re-polling device.poll', async () => {
    const runner = h.claimRunner('pub-4');
    const tokens: Tokens = {
      accessToken: 'ghu_checkpoint_token',
      refreshToken: 'ghr_checkpoint_refresh',
      expiresAt: h.now() + 3_600_000,
    };

    const device: ReturnType<typeof createGitHubDeviceFlow> = {
      start: vi.fn(async () => ({
        deviceCode: 'dev-code-once',
        userCode: 'CHKP-1234',
        expiresAt: h.now() + 900_000,
        intervalMs: 5_000,
      })),
      poll: vi.fn(async () => ({ kind: 'authorized' as const, tokens })),
    };

    let verifyCalls = 0;
    const verifyIdentity = vi.fn(async (t: Tokens) => {
      verifyCalls += 1;
      if (verifyCalls === 1) {
        // Confirm tokens were already checkpointed before verifyIdentity was invoked
        const stored = h.store.getCopilotFlow(owner.id, runner.id, flow.flowId)!;
        expect(stored.state).toBe('pending');
        expect(h.store.readRunnerCopilotFlowSecret(flow.flowId, stored.credentialRef!)).toEqual({
          userCode: 'CHKP-1234',
          tokens: t,
        });
        throw new ApiFailure('RATE_LIMITED');
      }
      return { subject: '42' };
    });

    const flows = createRunnerCopilotFlows({
      store: h.store,
      setup: h.setup,
      githubClientId: 'Iv1.client123',
      registrationBinding: 'reg-binding-1',
      device,
      verifyIdentity,
      resolveIdentityId: () => 'ident-owner',
      now: h.now,
    });

    const flow = await flows.start(owner, 'sess-1', runner.id);

    // Tick 1: device.poll authorizes -> tokens checkpointed -> verifyIdentity throws RATE_LIMITED -> flow stays pending with backoff
    h.advance(5_000);
    await flows.pollNext();
    expect(device.poll).toHaveBeenCalledTimes(1);
    expect(verifyIdentity).toHaveBeenCalledTimes(1);
    expect(flows.status(owner, 'sess-1', runner.id, flow.flowId)).toEqual({ state: 'pending' });

    // Not due yet after 5s because RATE_LIMITED bumped interval to 10s
    h.advance(5_000);
    await flows.pollNext();
    expect(verifyIdentity).toHaveBeenCalledTimes(1);

    // Tick 2 (10s after Tick 1): skips device.poll and retries verifyIdentity with checkpointed tokens -> ready!
    h.advance(5_000);
    await flows.pollNext();
    expect(device.poll).toHaveBeenCalledTimes(1);
    expect(verifyIdentity).toHaveBeenCalledTimes(2);
    expect(verifyIdentity).toHaveBeenLastCalledWith(tokens);
    expect(flows.status(owner, 'sess-1', runner.id, flow.flowId)).toEqual({ state: 'ready' });

    const paired = flows.complete(owner, 'sess-1', runner.id, flow.flowId);
    expect(paired.state).toBe('paired');
  });

  it('aborts cleanly and rotates issued tokens if flow is cancelled concurrently before checkpointCopilotFlowTokens commits', async () => {
    const runner = h.claimRunner('pub-5');
    const tokens: Tokens = {
      accessToken: 'ghu_cancelled',
      refreshToken: 'ghr_cancelled_mid_poll',
      expiresAt: h.now() + 3_600_000,
    };
    let flowIdToCancel = '';
    const rotated: string[] = [];
    const bgTasks: Promise<void>[] = [];

    const device: ReturnType<typeof createGitHubDeviceFlow> = {
      start: vi.fn(async () => ({
        deviceCode: 'dev-code-cancel',
        userCode: 'CNCL-1234',
        expiresAt: h.now() + 900_000,
        intervalMs: 5_000,
      })),
      poll: vi.fn(async () => {
        h.store.finishCopilotFlow(flowIdToCancel, 'cancelled');
        return { kind: 'authorized' as const, tokens };
      }),
    };
    const verifyIdentity = vi.fn(async () => ({ subject: '42' }));

    const flows = createRunnerCopilotFlows({
      store: h.store,
      setup: h.setup,
      githubClientId: 'Iv1.client123',
      registrationBinding: 'reg-binding-1',
      device,
      verifyIdentity,
      resolveIdentityId: () => 'ident-owner',
      fetcher: async (_input, init) => {
        const body = init?.body instanceof URLSearchParams ? init.body : null;
        if (body?.get('refresh_token')) rotated.push(body.get('refresh_token')!);
        return new Response(JSON.stringify({ access_token: 'ghu_rot' }), { status: 200 });
      },
      now: h.now,
      onBackground: (p) => { bgTasks.push(p); },
    });

    const flow = await flows.start(owner, 'sess-1', runner.id);
    flowIdToCancel = flow.flowId;
    h.advance(5_000);
    await flows.pollNext();
    await Promise.allSettled(bgTasks);
    expect(verifyIdentity).not.toHaveBeenCalled();
    expect(flows.status(owner, 'sess-1', runner.id, flow.flowId)).toEqual({ state: 'cancelled' });
    expect(rotated).toEqual(['ghr_cancelled_mid_poll']);
  });

  it('rejects non-expiring and refresh-token-less grants in both pollNext() and complete()', async () => {
    const runner = h.claimRunner('pub-6');
    const logs: string[] = [];
    const rotated: string[] = [];
    const bgTasks: Promise<void>[] = [];
    let pollTokens: Tokens = { accessToken: 'ghu_no_refresh', refreshToken: null, expiresAt: h.now() + 3_600_000 };

    const device: ReturnType<typeof createGitHubDeviceFlow> = {
      start: vi.fn(async () => ({
        deviceCode: 'dev-code-nonrot',
        userCode: 'NROT-1234',
        expiresAt: h.now() + 900_000,
        intervalMs: 5_000,
      })),
      poll: vi.fn(async () => ({ kind: 'authorized' as const, tokens: pollTokens })),
    };
    const verifyIdentity = vi.fn(async () => ({ subject: '42' }));

    const flows = createRunnerCopilotFlows({
      store: h.store,
      setup: h.setup,
      githubClientId: 'Iv1.client123',
      registrationBinding: 'reg-binding-1',
      device,
      verifyIdentity,
      resolveIdentityId: () => 'ident-owner',
      fetcher: async (_input, init) => {
        const body = init?.body instanceof URLSearchParams ? init.body : null;
        if (body?.get('refresh_token')) rotated.push(body.get('refresh_token')!);
        return new Response(JSON.stringify({ access_token: 'ghu_rot' }), { status: 200 });
      },
      now: h.now,
      onBackground: (p) => { bgTasks.push(p); },
      onLog: (_lvl, msg) => logs.push(msg),
    });

    // 1. Missing refreshToken -> pollNext marks failed, logs warning, never calls verifyIdentity
    const f1 = await flows.start(owner, 'sess-1', runner.id);
    h.advance(5_000);
    await flows.pollNext();
    expect(flows.status(owner, 'sess-1', runner.id, f1.flowId)).toEqual({ state: 'failed' });
    expect(verifyIdentity).not.toHaveBeenCalled();
    expect(logs.at(-1)).toBe('Runner Copilot grant requires an expiring rotatable token');

    // 2. Empty refreshToken -> rejected
    pollTokens = { accessToken: 'ghu_empty_refresh', refreshToken: '', expiresAt: h.now() + 3_600_000 };
    const f2 = await flows.start(owner, 'sess-1', runner.id);
    h.advance(5_000);
    await flows.pollNext();
    expect(flows.status(owner, 'sess-1', runner.id, f2.flowId)).toEqual({ state: 'failed' });

    // 3. Missing expiresAt (with refreshToken) -> rejected, marks failed, AND rotates the issued refresh token
    pollTokens = { accessToken: 'ghu_no_expiry', refreshToken: 'ghr_no_expiry', expiresAt: null };
    const f3 = await flows.start(owner, 'sess-1', runner.id);
    h.advance(5_000);
    await flows.pollNext();
    await Promise.allSettled(bgTasks);
    expect(flows.status(owner, 'sess-1', runner.id, f3.flowId)).toEqual({ state: 'failed' });
    expect(verifyIdentity).not.toHaveBeenCalled();
    expect(rotated).toEqual(['ghr_no_expiry']);

    // 4. complete() guard rejects non-rotatable ready secret, marks failed, throws AUTH_FLOW_NOT_READY
    const { flow: directNonRot } = h.store.createCopilotFlow({
      id: '44444444-4444-4444-8444-444444444444',
      runnerId: runner.id,
      userId: owner.id,
      sessionHash: sessionHash('sess-1'),
      expiresAt: h.now() + 60_000,
      nextPoll: h.now() + 5_000,
      intervalMs: 5_000,
      secret: { userCode: 'COMP-NROT', deviceCode: 'dc-comp-nrot' },
    });
    h.store.markCopilotFlowReady(directNonRot.id, {
      userCode: 'COMP-NROT',
      tokens: { accessToken: 'ghu_non_exp_ready', refreshToken: 'ghr_non_exp_ready', expiresAt: null },
      identity: { subject: '42', host: 'github.com' },
    });
    expect(() => flows.complete(owner, 'sess-1', runner.id, directNonRot.id)).toThrowError(
      expect.objectContaining({ code: 'AUTH_FLOW_NOT_READY' }),
    );
    await Promise.allSettled(bgTasks);
    expect(flows.status(owner, 'sess-1', runner.id, directNonRot.id)).toEqual({ state: 'failed' });
    expect(rotated).toEqual(['ghr_no_expiry', 'ghr_non_exp_ready']);
  });

  it('rotates issued tokens when ready/checkpointed flows are cancelled, expired, replaced, or fail/race during verifyIdentity', async () => {
    const runner = h.claimRunner('pub-7');
    const rotated: string[] = [];
    const bgTasks: Promise<void>[] = [];
    let tokenSeq = 0;
    const nextTokenPair = (): Tokens => {
      tokenSeq += 1;
      return {
        accessToken: `ghu_seq_${tokenSeq}`,
        refreshToken: `ghr_seq_${tokenSeq}`,
        expiresAt: h.now() + 3_600_000,
      };
    };

    let pollTokens = nextTokenPair();
    let verifyHook: ((tokens: Tokens) => Promise<{ subject: string }>) = async () => ({ subject: '42' });

    const device: ReturnType<typeof createGitHubDeviceFlow> = {
      start: vi.fn(async () => ({
        deviceCode: `dev-code-rot-${tokenSeq}`,
        userCode: `ROTA-000${tokenSeq + 1}`,
        expiresAt: h.now() + 60_000,
        intervalMs: 5_000,
      })),
      poll: vi.fn(async () => ({ kind: 'authorized' as const, tokens: pollTokens })),
    };

    const flows = createRunnerCopilotFlows({
      store: h.store,
      setup: h.setup,
      githubClientId: 'Iv1.client123',
      registrationBinding: 'reg-binding-1',
      device,
      verifyIdentity: (t) => verifyHook(t),
      resolveIdentityId: () => 'ident-owner',
      fetcher: async (_input, init) => {
        const body = init?.body instanceof URLSearchParams ? init.body : null;
        if (body?.get('refresh_token')) rotated.push(body.get('refresh_token')!);
        return new Response(JSON.stringify({ access_token: 'ghu_rot' }), { status: 200 });
      },
      now: h.now,
      onBackground: (p) => { bgTasks.push(p); },
    });

    // 1. Cancelling a ready flow rotates its refresh token
    const cancelFlow = await flows.start(owner, 'sess-1', runner.id);
    h.advance(5_000);
    await flows.pollNext();
    expect(flows.status(owner, 'sess-1', runner.id, cancelFlow.flowId)).toEqual({ state: 'ready' });
    flows.cancel(owner, 'sess-1', runner.id, cancelFlow.flowId);
    await Promise.allSettled(bgTasks);
    expect(rotated).toEqual(['ghr_seq_1']);

    // 2. Expiring a ready flow rotates its refresh token on pollNext() sweep
    pollTokens = nextTokenPair();
    const expireFlow = await flows.start(owner, 'sess-1', runner.id);
    h.advance(5_000);
    await flows.pollNext();
    expect(flows.status(owner, 'sess-1', runner.id, expireFlow.flowId)).toEqual({ state: 'ready' });
    h.advance(60_000);
    await flows.pollNext();
    await Promise.allSettled(bgTasks);
    expect(flows.status(owner, 'sess-1', runner.id, expireFlow.flowId)).toEqual({ state: 'expired' });
    expect(rotated).toEqual(['ghr_seq_1', 'ghr_seq_2']);

    // 3. Replacing a ready flow from another session rotates its refresh token
    pollTokens = nextTokenPair();
    const replacedFlow = await flows.start(owner, 'sess-1', runner.id);
    h.advance(5_000);
    await flows.pollNext();
    expect(flows.status(owner, 'sess-1', runner.id, replacedFlow.flowId)).toEqual({ state: 'ready' });
    const replacementFlow = await flows.start(owner, 'sess-2', runner.id);
    await Promise.allSettled(bgTasks);
    expect(flows.status(owner, 'sess-1', runner.id, replacedFlow.flowId)).toEqual({ state: 'cancelled' });
    expect(rotated).toEqual(['ghr_seq_1', 'ghr_seq_2', 'ghr_seq_3']);

    // 4. Cancellation while verifyIdentity is in flight (markCopilotFlowReady returns false) rotates tokens
    pollTokens = nextTokenPair();
    verifyHook = async () => {
      // Simulate concurrent expiry/cancellation directly on DB while verifyIdentity is in flight
      h.db.prepare("UPDATE runner_copilot_flows SET state = 'cancelled', credential_ref = NULL WHERE id = ?").run(replacementFlow.flowId);
      return { subject: '42' };
    };
    h.advance(5_000);
    await flows.pollNext();
    await Promise.allSettled(bgTasks);
    expect(rotated).toEqual(['ghr_seq_1', 'ghr_seq_2', 'ghr_seq_3', 'ghr_seq_4']);

    // 5. Non-rate-limit error during verifyIdentity after checkpointing rotates tokens
    pollTokens = nextTokenPair();
    verifyHook = async () => {
      throw new ApiFailure('PROVIDER_ERROR');
    };
    const errFlow = await flows.start(owner, 'sess-2', runner.id);
    h.advance(5_000);
    await flows.pollNext();
    await Promise.allSettled(bgTasks);
    expect(flows.status(owner, 'sess-2', runner.id, errFlow.flowId)).toEqual({ state: 'failed' });
    expect(rotated).toEqual(['ghr_seq_1', 'ghr_seq_2', 'ghr_seq_3', 'ghr_seq_4', 'ghr_seq_5']);

    // 6. Owner mismatch racing with concurrent cancellation still falls back to rotating tokens
    pollTokens = nextTokenPair();
    let raceFlowId = '';
    verifyHook = async () => {
      h.db.prepare("UPDATE runner_copilot_flows SET state = 'cancelled', credential_ref = NULL WHERE id = ?").run(raceFlowId);
      return { subject: '999' };
    };
    const raceFlow = await flows.start(owner, 'sess-2', runner.id);
    raceFlowId = raceFlow.flowId;
    h.advance(5_000);
    await flows.pollNext();
    await Promise.allSettled(bgTasks);
    expect(rotated).toEqual(['ghr_seq_1', 'ghr_seq_2', 'ghr_seq_3', 'ghr_seq_4', 'ghr_seq_5', 'ghr_seq_6']);
  });

  it('rotateTokensBestEffort posts refresh_token rotation with timeout and swallows network failures without logging secrets', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const logs: string[] = [];
    let shouldFail = false;

    const fetcher: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      if (shouldFail) throw new Error('ECONNREFUSED ghr_super_secret_refresh');
      return new Response(JSON.stringify({ access_token: 'ghu_new' }), { status: 200 });
    };

    const flows = createRunnerCopilotFlows({
      store: h.store,
      setup: h.setup,
      githubClientId: 'Iv1.client123',
      registrationBinding: 'reg-binding-1',
      device: { start: vi.fn(), poll: vi.fn() },
      verifyIdentity: async () => ({ subject: '42' }),
      resolveIdentityId: () => 'ident-owner',
      fetcher,
      now: h.now,
      onLog: (_lvl, msg) => logs.push(msg),
    });

    // No refresh token -> no-op
    await flows.rotateTokensBestEffort({ accessToken: 'ghu_only', refreshToken: null, expiresAt: null });
    expect(calls).toHaveLength(0);

    // With refresh token -> POSTs to GitHub OAuth endpoint with form body + AbortSignal
    await flows.rotateTokensBestEffort({
      accessToken: 'ghu_old_secret',
      refreshToken: 'ghr_super_secret_refresh',
      expiresAt: null,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://github.com/login/oauth/access_token');
    expect(calls[0]!.init?.method).toBe('POST');
    expect(calls[0]!.init?.signal).toBeInstanceOf(AbortSignal);
    const body = calls[0]!.init?.body as URLSearchParams;
    expect(body.get('client_id')).toBe('Iv1.client123');
    expect(body.get('grant_type')).toBe('refresh_token');
    expect(body.get('refresh_token')).toBe('ghr_super_secret_refresh');

    // Network failure -> swallowed, never throws, never logs secret
    shouldFail = true;
    await expect(flows.rotateTokensBestEffort({
      accessToken: 'ghu_old_secret',
      refreshToken: 'ghr_super_secret_refresh',
      expiresAt: null,
    })).resolves.toBeUndefined();
    expect(logs.join('\n')).not.toContain('ghr_super_secret_refresh');
    expect(logs.join('\n')).not.toContain('ghu_old_secret');
  });
});
