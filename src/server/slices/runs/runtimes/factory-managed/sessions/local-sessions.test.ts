import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { context, logs, metrics, propagation, ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import type SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeOptions } from '../../../../../core/copilot/runtime.js';
import { ApiFailure } from '../../../../../core/http/problems.js';
import { openMigratedTestDb } from '../../../../../core/persistence/test-db.test-helper.js';
import { createRunStore, type NewRun, type RunStore } from '../../../store/store.js';
import { createActivityEventBus, type ActivityStreamMessage } from '../../../activity/bus.js';
import { createActivityIngest } from '../../../activity/ingest.js';
import type { RawSdkEvent } from '../../../activity/sdk-catalog.js';
import { startBackendTelemetry } from '../../../../../core/telemetry/sdk.js';
import { resolvePhaseAgent } from '../agent-binding.js';
import { createDefaultLocalClient } from './client-pool.js';
import { DEFAULT_LOCAL_TURN_TIMEOUT_MS } from './constants.js';
import { fitConsolePayload, sanitizeConsoleExtra } from './event-bridge.js';
import type { LocalSdkClient, LocalSdkSession, LocalSdkSessionConfig, LocalTurnLaunch } from './types.js';
import {
  createLocalSessionSupervisor,
  DEFAULT_MAX_CONCURRENT_LOCAL_SESSIONS,
  type LocalClientFactory,
} from './supervisor.js';
import { planOf } from '../../../fake-ports.test-helper.js';

const databases: SQLite.Database[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  for (const db of databases.splice(0)) {
    if (db.open) db.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

const baseSha = 'a'.repeat(40);

const newRun = (issue: number, patch: Partial<NewRun> = {}): NewRun => ({
  requesterId: 'alice',
  connectionId: 'conn',
  repoId: 'repo',
  identityId: 'identity',
  connectionGeneration: 1,
  copilotAccountId: 'copilot',
  repoOwner: 'org',
  repoName: 'repo',
  providerRepoId: '7',
  defaultBranch: 'main',
  requesterLogin: 'alice',
  requesterGithubId: '14',
  workItemKey: String(issue),
  parentIssueNumber: issue,
  title: `Issue #${issue}`,
  issueUrl: `https://github.com/org/repo/issues/${issue}`,
  workMode: 'factory_managed',
  planner: { model: 'claude-opus-4', reasoningEffort: 'medium' },
  implementer: { model: 'gpt-5', reasoningEffort: 'high' },
  reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
  merger: { model: 'claude-sonnet-4', reasoningEffort: null },
  ...patch,
});

function createTestStore() {
  const db = openMigratedTestDb();
  databases.push(db);
  db.exec(`
    INSERT INTO users VALUES ('alice');
    INSERT INTO identities (id,user_id,provider,issuer,subject)
      VALUES ('identity','alice','github','github.com','14');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','5','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at)
      VALUES ('conn','repo','alice','identity',1);
  `);
  const clock = { now: 10_000 };
  const store = createRunStore(db, () => clock.now);
  const bus = createActivityEventBus();
  const activityIngest = createActivityIngest({ store, bus, now: () => clock.now });
  return { db, clock, store, bus, activityIngest };
}

function seedTurn(
  store: RunStore,
  issue: number,
  options: {
    runId?: string;
    role?: 'planner' | 'implementer' | 'reviewer' | 'resolver';
    pieceId?: string | null;
    passKind?: LocalTurnLaunch['passKind'];
    model?: string;
    reasoningEffort?: string | null;
    workspacePath?: string;
    prompt?: string;
    copilotToken?: () => Promise<string>;
  } = {},
): LocalTurnLaunch {
  const runId = options.runId ?? store.createRun(newRun(issue));
  if (options.pieceId && !store.pieces(runId).some((p) => p.pieceId === options.pieceId)) {
    store.createPieces(runId, planOf({
      summary: 'Test plan',
      pieces: [
        {
          id: options.pieceId,
          title: 'Piece',
          scope: 'scope',
          acceptanceChecks: ['passes'],
          dependsOn: [],
        },
      ],
    }));
  }
  const session = store.addSession({
    runId,
    pieceId: options.pieceId ?? null,
    role: options.role ?? 'planner',
    workMode: 'factory_managed',
    model: options.model ?? 'claude-opus-4',
    reasoningEffort: options.reasoningEffort !== undefined ? options.reasoningEffort : 'medium',
    sessionId: null,
    headSha: baseSha,
    pendingTurnId: null,
  });
  store.addLocalTurn({
    sessionRowId: session.id,
    runId,
    passKind: options.passKind ?? 'planner_initial',
    baseSha,
  });
  return {
    runId,
    sessionRowId: session.id,
    pieceId: options.pieceId ?? null,
    passKind: options.passKind ?? 'planner_initial',
    workspacePath: options.workspacePath ?? makeTempDir('factory-local-ws-'),
    model: options.model ?? 'claude-opus-4',
    reasoningEffort: options.reasoningEffort !== undefined ? options.reasoningEffort : 'medium',
    prompt: options.prompt ?? 'SECRET_PROMPT_BODY_DO_NOT_LOG',
    copilotToken: options.copilotToken ?? (async () => 'ghu_secret_ephemeral_token_12345'),
  };
}

interface FakeSessionHandle {
  sessionId: string;
  emit(event: RawSdkEvent): void;
  finish(value?: unknown): void;
  fail(error: unknown): void;
  aborted: boolean;
  disconnected: boolean;
  forceStopped: boolean;
  clientOptions: RuntimeOptions;
  sessionConfig: LocalSdkSessionConfig;
  sendPrompt: string | null;
  sendTimeoutMs: number | undefined;
}

let fakeSessionCounter = 0;

function createFakeClientFactory(options: {
  metrics?: unknown;
  autoComplete?: boolean;
  onCreated?: (handle: FakeSessionHandle) => void;
} = {}) {
  const handles: FakeSessionHandle[] = [];

  const factory: LocalClientFactory = async (clientOptions) => {
    let forceStopped = false;
    let currentHandle: FakeSessionHandle | undefined;

    const client: LocalSdkClient = {
      async start() {},
      async forceStop() {
        forceStopped = true;
        if (currentHandle) currentHandle.forceStopped = true;
      },
      async createSession(sessionConfig) {
        fakeSessionCounter += 1;
        const sessionId = `sdk-session-${fakeSessionCounter}`;
        const listeners = new Set<(event: RawSdkEvent) => void>();
        const pending = Promise.withResolvers<unknown>();

        const handle: FakeSessionHandle = {
          sessionId,
          emit(event) {
            for (const listener of [...listeners]) listener(event);
          },
          finish(value) {
            pending.resolve(value);
          },
          fail(error) {
            pending.reject(error);
          },
          aborted: false,
          disconnected: false,
          forceStopped,
          clientOptions,
          sessionConfig,
          sendPrompt: null,
          sendTimeoutMs: undefined,
        };
        currentHandle = handle;
        handles.push(handle);

        const session: LocalSdkSession = {
          sessionId,
          on(handler) {
            listeners.add(handler);
            return () => listeners.delete(handler);
          },
          async sendAndWait(input, timeoutMs) {
            handle.sendPrompt = input.prompt;
            handle.sendTimeoutMs = timeoutMs;
            options.onCreated?.(handle);
            if (options.autoComplete) {
              pending.resolve(undefined);
            }
            return pending.promise;
          },
          async abort() {
            handle.aborted = true;
          },
          async disconnect() {
            handle.disconnected = true;
          },
          rpc: {
            usage: {
              async getMetrics() {
                if (typeof options.metrics === 'function') {
                  return (options.metrics as () => Promise<unknown>)();
                }
                return options.metrics ?? {
                  aiCreditsStatus: 'complete',
                  totalNanoAiu: 2_500_000_000,
                  totalPremiumRequestCost: 3,
                };
              },
            },
          },
        };
        return session;
      },
    };
    return client;
  };

  return { factory, handles };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition.');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('createLocalSessionSupervisor', () => {
  it('exports default concurrency and timeout constants', () => {
    expect(DEFAULT_MAX_CONCURRENT_LOCAL_SESSIONS).toBe(2);
    expect(DEFAULT_LOCAL_TURN_TIMEOUT_MS).toBe(1_800_000);
  });

  it('runs turns asynchronously, strips child env, logs category-only deduplicated activity, captures SDK costs, cleans up, and wakes the run', async () => {
    const { store, clock, activityIngest } = createTestStore();
    const savedEnv = {
      FACTORY_SECRET_TEST: process.env['FACTORY_SECRET_TEST'],
      GITHUB_TOKEN: process.env['GITHUB_TOKEN'],
      GH_TOKEN: process.env['GH_TOKEN'],
    };
    process.env['FACTORY_SECRET_TEST'] = 'vault-key-must-never-leak';
    process.env['GITHUB_TOKEN'] = 'ghp_host_token_must_never_leak';
    process.env['GH_TOKEN'] = 'gho_host_token_must_never_leak';

    try {
      const workspace = makeTempDir('factory-local-happy-');
      const launch = seedTurn(store, 42, { workspacePath: workspace });
      store.schedule(launch.runId, 999_999);

      const { factory, handles } = createFakeClientFactory();
      const supervisor = createLocalSessionSupervisor({
        store,
        activityIngest,
        createClient: factory,
        now: () => (clock.now += 100),
      });

      // enqueue must be synchronous and non-blocking, and idempotent by sessionRowId
      supervisor.enqueue(launch);
      supervisor.enqueue(launch);
      expect(supervisor.isLive(launch.sessionRowId)).toBe(true);

      await waitFor(() => handles.length === 1 && handles[0]!.sendPrompt !== null);
      const handle = handles[0]!;

      // Verify stripped env and client options (baseDirectory points to ephemeralHome, not workspace)
      expect(handle.clientOptions.gitHubToken).toBe('ghu_secret_ephemeral_token_12345');
      expect(handle.clientOptions.useLoggedInUser).toBe(false);
      expect(handle.clientOptions.mode).toBe('empty');
      expect(handle.clientOptions.logLevel).toBe('none');
      expect(handle.clientOptions.workingDirectory).toBe(workspace);
      expect(handle.clientOptions.env['FACTORY_SECRET_TEST']).toBeUndefined();
      expect(handle.clientOptions.env['GITHUB_TOKEN']).toBeUndefined();
      expect(handle.clientOptions.env['GH_TOKEN']).toBeUndefined();
      expect(handle.clientOptions.env['GIT_PAGER']).toBe('cat');
      expect(handle.clientOptions.env['PAGER']).toBe('cat');
      expect(handle.clientOptions.env['GIT_TERMINAL_PROMPT']).toBe('0');
      if (process.platform === 'win32') {
        expect(handle.clientOptions.env['PATHEXT']).toContain('.EXE');
        expect(handle.clientOptions.env['ComSpec']).toBeTruthy();
      }
      const ephemeralHome = handle.clientOptions.env['HOME'] as string;
      expect(ephemeralHome).toBeTruthy();
      expect(handle.clientOptions.baseDirectory).toBe(ephemeralHome);
      expect(handle.clientOptions.baseDirectory).not.toBe(workspace);
      expect(handle.clientOptions.env['USERPROFILE']).toBe(ephemeralHome);
      expect(existsSync(ephemeralHome)).toBe(true);

      // Verify session config isolation
      expect(handle.sessionConfig.model).toBe('claude-opus-4');
      expect(handle.sessionConfig.reasoningEffort).toBe('medium');
      expect(handle.sessionConfig.workingDirectory).toBe(workspace);
      expect(handle.sessionConfig.customAgentsLocalOnly).toBe(true);
      expect(handle.sessionConfig.mcpServers).toEqual({});
      const plannerTools = [
        'custom:get_run_context',
        'custom:submit_plan',
        'custom:ask_requester',
        'custom:report_finding',
      ];
      if (process.platform === 'win32') {
        expect(handle.sessionConfig.availableTools).toEqual(['builtin:*', ...plannerTools, 'custom:powershell']);
        expect(handle.sessionConfig.excludedTools).toContain('builtin:write_powershell');
        const psTool = handle.sessionConfig.tools?.find((t) => t.name === 'powershell');
        expect(psTool?.overridesBuiltInTool).toBe(true);
      } else {
        expect(handle.sessionConfig.availableTools).toEqual(['builtin:*', ...plannerTools]);
        expect(handle.sessionConfig.tools?.map((t) => t.name)).toEqual([
          'get_run_context',
          'submit_plan',
          'ask_requester',
          'report_finding',
        ]);
      }
      expect('onUserInputRequest' in handle.sessionConfig).toBe(false);
      // Permission guard wired to workspacePath
      expect(handle.sessionConfig.onPermissionRequest({ kind: 'mcp' })).toEqual({
        kind: 'reject',
        feedback: expect.any(String),
      });
      expect(handle.sessionConfig.onPermissionRequest({ kind: 'read', path: '../outside.txt' })).toEqual({
        kind: 'reject',
        feedback: expect.any(String),
      });

      // Emit root + tool + sub-agent events (with duplicate consecutive tool categories)
      handle.emit({ type: 'assistant.turn_start', data: { turnId: 't1' } });
      handle.emit({ type: 'assistant.turn_start', data: { turnId: 't2' } }); // should not duplicate Turn started
      handle.emit({ type: 'tool.execution_start', data: { toolName: 'edit', arguments: 'SECRET_FILE_CONTENT' } });
      handle.emit({ type: 'tool.execution_start', data: { toolName: 'create' } }); // consecutive Edited files -> dedup
      handle.emit({ type: 'tool.execution_start', data: { toolName: 'powershell', command: 'echo SECRET_CMD' } });
      handle.emit({ type: 'tool.execution_start', data: { toolName: 'grep' } });
      handle.emit({ type: 'tool.execution_start', data: { toolName: 'view' } });
      handle.emit({ type: 'assistant.turn_start', agentId: 'sub-1', data: { turnId: 'st1' } }); // sub-agent ignored
      handle.emit({ type: 'assistant.turn_end', agentId: 'sub-1', data: { turnId: 'st1' } }); // sub-agent ignored
      handle.emit({ type: 'session.error', data: { message: 'SECRET_ERROR_DO_NOT_LOG' } }); // heartbeat only, never logged
      handle.emit({ type: 'assistant.turn_end', data: { turnId: 't2' } });

      handle.finish({ data: { content: 'SECRET_TRANSCRIPT_DO_NOT_LOG' } });

      await waitFor(() => !supervisor.isLive(launch.sessionRowId));

      // Verify turn completed
      const turn = store.localTurn(launch.sessionRowId)!;
      expect(turn.status).toBe('completed');
      expect(turn.startedAt).not.toBeNull();
      expect(turn.endedAt).not.toBeNull();
      expect(turn.heartbeatAt).not.toBeNull();
      expect(turn.errorCode).toBeNull();
      expect(turn.errorNote).toBeNull();

      // Verify session updated with SDK sessionId + usage
      const sessionRow = store.sessions(launch.runId).find((s) => s.id === launch.sessionRowId)!;
      expect(sessionRow.sessionId).toBe(handle.sessionId);
      expect(sessionRow.providerState).toBe('completed');
      expect(sessionRow.usageSource).toBe('sdk');
      expect(sessionRow.usage).toEqual({ aiCredits: 2.5, premiumRequests: 3 });
      expect(sessionRow.turnEndedAt).not.toBeNull();

      // Verify cost checkpoint captured
      const checkpoints = store.costCheckpoints(launch.runId);
      expect(checkpoints).toHaveLength(1);
      expect(checkpoints[0]!.source).toBe('sdk');
      expect(checkpoints[0]!.sourceId).toBe(handle.sessionId);
      expect(checkpoints[0]!.stage).toBe('planning');
      expect(checkpoints[0]!.usage).toEqual({ aiCredits: 2.5, premiumRequests: 3 });

      // Verify deduplicated category-only activity with zero secret/prompt/transcript leakage
      const activity = store.activity(launch.runId, 50).reverse();
      expect(activity.map((a) => [a.kind, a.label])).toEqual([
        ['turn_started', 'Turn started'],
        ['tool', 'Edited files'],
        ['tool', 'Ran a command'],
        ['tool', 'Searched'],
        ['tool', 'Used a tool'],
        ['turn_ended', 'Turn ended'],
      ]);
      const serialized = JSON.stringify({ activity, turn });
      expect(serialized).not.toContain('SECRET_PROMPT');
      expect(serialized).not.toContain('SECRET_FILE_CONTENT');
      expect(serialized).not.toContain('SECRET_CMD');
      expect(serialized).not.toContain('SECRET_TRANSCRIPT');
      expect(serialized).not.toContain('ghu_secret');

      // Verify cleanup and immediate schedule wake-up
      expect(handle.disconnected).toBe(true);
      expect(handle.forceStopped).toBe(true);
      expect(existsSync(ephemeralHome)).toBe(false);
      expect(store.run(launch.runId)!.nextPollAt).toBeLessThanOrEqual(clock.now);
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('enforces maxConcurrent = 2 FIFO queueing and max 1 active turn per run', async () => {
    const { store, clock, activityIngest } = createTestStore();
    const { factory, handles } = createFakeClientFactory();
    const supervisor = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: factory,
      maxConcurrent: 2,
      now: () => (clock.now += 10),
    });

    const run1Turn1 = seedTurn(store, 101, { role: 'planner', reasoningEffort: null });
    const run1Turn2 = seedTurn(store, 101, {
      runId: run1Turn1.runId,
      role: 'implementer',
      pieceId: 'p1',
      passKind: 'implement_piece',
    });
    const run2Turn = seedTurn(store, 102, { role: 'planner' });
    const run3Turn = seedTurn(store, 103, { role: 'planner' });

    supervisor.enqueue(run1Turn1);
    supervisor.enqueue(run1Turn2); // same runId -> must NOT occupy 2nd slot while run1Turn1 is running
    supervisor.enqueue(run2Turn); // different runId -> takes 2nd slot immediately
    supervisor.enqueue(run3Turn); // global cap full -> waits FIFO

    await waitFor(() => handles.length === 2 && handles.every((h) => h.sendPrompt !== null));
    // Verify reasoningEffort is omitted when null
    expect('reasoningEffort' in handles[0]!.sessionConfig).toBe(false);
    expect(store.localTurn(run1Turn1.sessionRowId)!.status).toBe('running');
    expect(store.localTurn(run1Turn2.sessionRowId)!.status).toBe('queued');
    expect(store.localTurn(run2Turn.sessionRowId)!.status).toBe('running');
    expect(store.localTurn(run3Turn.sessionRowId)!.status).toBe('queued');
    expect(supervisor.isLive(run1Turn2.sessionRowId)).toBe(true);
    expect(supervisor.isLive(run3Turn.sessionRowId)).toBe(true);

    // Finish run2Turn -> run1Turn1 still owns run1, so run3Turn starts next (work-conserving FIFO)
    handles[1]!.finish();
    await waitFor(() => handles.length === 3 && handles[2]!.sendPrompt !== null);
    expect(store.localTurn(run3Turn.sessionRowId)!.status).toBe('running');
    expect(store.localTurn(run1Turn2.sessionRowId)!.status).toBe('queued');

    // Finish run1Turn1 -> run1Turn2 now becomes eligible and starts
    handles[0]!.finish();
    await waitFor(() => handles.length === 4 && handles[3]!.sendPrompt !== null);
    expect(store.localTurn(run1Turn2.sessionRowId)!.status).toBe('running');

    // Finish remaining
    handles[2]!.finish();
    handles[3]!.finish();
    await waitFor(() =>
      !supervisor.isLive(run1Turn2.sessionRowId) && !supervisor.isLive(run3Turn.sessionRowId),
    );
    expect(store.localTurn(run1Turn2.sessionRowId)!.status).toBe('completed');
    expect(store.localTurn(run3Turn.sessionRowId)!.status).toBe('completed');
  });

  it('handles turn timeout by aborting session, force-stopping client, and marking timed_out', async () => {
    const { store, clock, activityIngest } = createTestStore();
    const { factory, handles } = createFakeClientFactory();
    const supervisor = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: factory,
      turnTimeoutMs: 40,
      now: () => (clock.now += 10),
    });

    const launch = seedTurn(store, 201);
    supervisor.enqueue(launch);

    await waitFor(() => !supervisor.isLive(launch.sessionRowId));
    expect(handles).toHaveLength(1);
    expect(handles[0]!.aborted).toBe(true);
    expect(handles[0]!.forceStopped).toBe(true);

    const turn = store.localTurn(launch.sessionRowId)!;
    expect(turn.status).toBe('timed_out');
    expect(turn.errorCode).toBe('LOCAL_SESSION_TIMEOUT');
    expect(turn.errorNote).toBe('Local Copilot session timed out.');
    expect(store.sessions(launch.runId)[0]!.providerState).toBe('timed_out');
  });

  it('classifies auth errors and unexpected failures without leaking secrets or prompts', async () => {
    const { store, clock, activityIngest } = createTestStore();
    const { factory } = createFakeClientFactory({
      metrics: async () => {
        throw new Error('metrics unavailable');
      },
    });
    const supervisor = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: factory,
      now: () => (clock.now += 10),
    });

    const defaultSupervisor = createLocalSessionSupervisor({ store, activityIngest });
    expect(defaultSupervisor.recoverInterrupted()).toBe(0);

    const authLaunch = seedTurn(store, 301, {
      copilotToken: async () => {
        throw new ApiFailure('COPILOT_REAUTH_REQUIRED');
      },
    });
    const grantAuthLaunch = seedTurn(store, 304, {
      copilotToken: async () => {
        throw new ApiFailure('GRANT_REAUTH_REQUIRED');
      },
    });
    const genericFailureLaunch = seedTurn(store, 302, {
      copilotToken: async () => {
        throw new Error('raw provider error containing ghu_secret_token and SECRET_PROMPT');
      },
    });
    const otherApiFailureLaunch = seedTurn(store, 303, {
      copilotToken: async () => {
        throw new ApiFailure('PROVIDER_ERROR');
      },
    });
    const tokenTimeoutLaunch = seedTurn(store, 305, {
      copilotToken: async () => {
        throw new Error('Request timed out');
      },
    });

    supervisor.enqueue(authLaunch);
    supervisor.enqueue(grantAuthLaunch);
    supervisor.enqueue(genericFailureLaunch);
    supervisor.enqueue(otherApiFailureLaunch);
    supervisor.enqueue(tokenTimeoutLaunch);

    await waitFor(
      () =>
        !supervisor.isLive(authLaunch.sessionRowId) &&
        !supervisor.isLive(grantAuthLaunch.sessionRowId) &&
        !supervisor.isLive(genericFailureLaunch.sessionRowId) &&
        !supervisor.isLive(otherApiFailureLaunch.sessionRowId) &&
        !supervisor.isLive(tokenTimeoutLaunch.sessionRowId),
    );

    const authTurn = store.localTurn(authLaunch.sessionRowId)!;
    expect(authTurn.status).toBe('failed');
    expect(authTurn.errorCode).toBe('COPILOT_REAUTH_REQUIRED');
    expect(store.sessions(authLaunch.runId)[0]!.providerState).toBe('failed');

    const grantTurn = store.localTurn(grantAuthLaunch.sessionRowId)!;
    expect(grantTurn.status).toBe('failed');
    expect(grantTurn.errorCode).toBe('COPILOT_REAUTH_REQUIRED');

    const genericTurn = store.localTurn(genericFailureLaunch.sessionRowId)!;
    expect(genericTurn.status).toBe('failed');
    expect(genericTurn.errorCode).toBe('LOCAL_SESSION_FAILED');
    expect(genericTurn.errorNote).not.toContain('ghu_secret_token');
    expect(genericTurn.errorNote).not.toContain('SECRET_PROMPT');

    const apiTurn = store.localTurn(otherApiFailureLaunch.sessionRowId)!;
    expect(apiTurn.status).toBe('failed');
    expect(apiTurn.errorCode).toBe('PROVIDER_ERROR');

    const timeoutTurn = store.localTurn(tokenTimeoutLaunch.sessionRowId)!;
    expect(timeoutTurn.status).toBe('timed_out');
    expect(timeoutTurn.errorCode).toBe('LOCAL_SESSION_TIMEOUT');
  });

  it('completes cleanly when usage metrics fail or report zero usage', async () => {
    const { store, clock, activityIngest } = createTestStore();
    const { factory: throwingFactory } = createFakeClientFactory({
      autoComplete: true,
      metrics: async () => {
        throw new Error('metrics rpc failed');
      },
    });
    const supervisor1 = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: throwingFactory,
      now: () => (clock.now += 10),
    });
    const launch1 = seedTurn(store, 310);
    supervisor1.enqueue(launch1);
    await waitFor(() => !supervisor1.isLive(launch1.sessionRowId));
    expect(store.localTurn(launch1.sessionRowId)!.status).toBe('completed');
    expect(store.costCheckpoints(launch1.runId)).toHaveLength(0);

    const { factory: zeroFactory } = createFakeClientFactory({
      autoComplete: true,
      metrics: { aiCreditsStatus: 'complete', totalNanoAiu: 0, totalPremiumRequestCost: 0 },
    });
    const supervisor2 = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: zeroFactory,
      now: () => (clock.now += 10),
    });
    const launch2 = seedTurn(store, 311);
    supervisor2.enqueue(launch2);
    await waitFor(() => !supervisor2.isLive(launch2.sessionRowId));
    expect(store.localTurn(launch2.sessionRowId)!.status).toBe('completed');
    expect(store.sessions(launch2.runId)[0]!.usageSource).toBeNull();
  });

  it('abortForRun aborts running and queued turns for that run only, and abortAll stops all remaining turns', async () => {
    const { store, clock, activityIngest } = createTestStore();
    const { factory, handles } = createFakeClientFactory();
    const supervisor = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: factory,
      maxConcurrent: 2,
      now: () => (clock.now += 10),
    });

    const runA1 = seedTurn(store, 401, { role: 'planner' });
    const runA2 = seedTurn(store, 401, {
      runId: runA1.runId,
      role: 'implementer',
      pieceId: 'p1',
      passKind: 'implement_piece',
    });
    const runB = seedTurn(store, 402, { role: 'planner' });
    const runC = seedTurn(store, 403, { role: 'planner' });

    supervisor.enqueue(runA1);
    supervisor.enqueue(runA2); // queued for runA
    supervisor.enqueue(runB); // running in slot 2
    supervisor.enqueue(runC); // queued in slot 3

    await waitFor(() => handles.length === 2 && handles.every((h) => h.sendPrompt !== null));

    await supervisor.abortForRun(runA1.runId);

    // Both runA1 (running) and runA2 (queued) must be aborted and retired
    expect(handles[0]!.aborted).toBe(true);
    expect(handles[0]!.forceStopped).toBe(true);
    expect(store.localTurn(runA1.sessionRowId)!.status).toBe('aborted');
    expect(store.localTurn(runA2.sessionRowId)!.status).toBe('aborted');
    expect(store.sessions(runA1.runId).every((s) => !s.active && s.providerState === 'cancelled')).toBe(true);

    // runB stayed untouched and runC was pumped into the freed slot
    await waitFor(() => handles.length === 3 && handles[2]!.sendPrompt !== null);
    expect(store.localTurn(runB.sessionRowId)!.status).toBe('running');
    expect(store.localTurn(runC.sessionRowId)!.status).toBe('running');

    // Queue another turn then abortAll
    const runD = seedTurn(store, 404, { role: 'planner' });
    supervisor.enqueue(runD);
    await supervisor.abortAll();

    expect(store.localTurn(runB.sessionRowId)!.status).toBe('aborted');
    expect(store.localTurn(runC.sessionRowId)!.status).toBe('aborted');
    expect(store.localTurn(runD.sessionRowId)!.status).toBe('aborted');
    expect(supervisor.isLive(runB.sessionRowId)).toBe(false);
    expect(supervisor.isLive(runC.sessionRowId)).toBe(false);
    expect(supervisor.isLive(runD.sessionRowId)).toBe(false);
    expect(handles).toHaveLength(3); // runD was never launched during shutdown
  });

  it('recoverInterrupted marks orphaned active DB turns as failed and retires their sessions while sparing live turns', async () => {
    const { store, clock, activityIngest } = createTestStore();
    const { factory, handles } = createFakeClientFactory();
    const supervisor = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: factory,
      now: () => (clock.now += 10),
    });

    // Orphaned turns already in DB from before restart (never enqueued in this supervisor)
    const orphanQueued = seedTurn(store, 501);
    const orphanRunning = seedTurn(store, 502);
    store.updateLocalTurn(orphanRunning.sessionRowId, { status: 'running', startedAt: 5_000 });

    // Live turn currently running in this supervisor
    const liveTurn = seedTurn(store, 503);
    supervisor.enqueue(liveTurn);
    await waitFor(() => handles.length === 1 && handles[0]!.sendPrompt !== null);

    const recovered = supervisor.recoverInterrupted();
    expect(recovered).toBe(2);

    for (const orphan of [orphanQueued, orphanRunning]) {
      const turn = store.localTurn(orphan.sessionRowId)!;
      expect(turn.status).toBe('failed');
      expect(turn.errorCode).toBe('LOCAL_SESSION_INTERRUPTED');
      expect(turn.errorNote).toBe('Local session was interrupted by a server restart.');
      expect(turn.endedAt).not.toBeNull();

      const session = store.sessions(orphan.runId).find((s) => s.id === orphan.sessionRowId)!;
      expect(session.active).toBe(false);
      expect(session.providerState).toBe('failed');
    }

    // Live turn remains running and active
    expect(store.localTurn(liveTurn.sessionRowId)!.status).toBe('running');
    expect(store.sessions(liveTurn.runId)[0]!.active).toBe(true);

    // Running recoverInterrupted again is idempotent
    expect(supervisor.recoverInterrupted()).toBe(0);

    await supervisor.abortAll();
  });

  it('handles abort during token acquisition, missing run abort, SDK timeout rejection, partial metrics, and cleanup failures', async () => {
    const { store, clock, activityIngest } = createTestStore();

    // 1. Default client factory constructs a CopilotClient without spawning until start()
    const ws = makeTempDir('factory-local-default-client-');
    const defaultClient = await createDefaultLocalClient({
      gitHubToken: 'ghu_unused',
      useLoggedInUser: false,
      mode: 'empty',
      workingDirectory: ws,
      baseDirectory: ws,
      env: {},
      logLevel: 'none',
    });
    expect(typeof defaultClient.start).toBe('function');
    expect(typeof defaultClient.createSession).toBe('function');
    expect(typeof defaultClient.forceStop).toBe('function');

    // 2. Abort while copilotToken() is still pending (before client/session exist) + abortForRun on unknown run
    const tokenGate = Promise.withResolvers<string>();
    const { factory } = createFakeClientFactory({
      autoComplete: true,
      metrics: { totalPremiumRequestCost: 2 },
    });
    const supervisor = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: factory,
      now: () => (clock.now += 10),
    });

    await supervisor.abortForRun('no-such-run');

    const abortDuringToken = seedTurn(store, 601, {
      copilotToken: () => tokenGate.promise,
    });
    supervisor.enqueue(abortDuringToken);
    await supervisor.abortForRun(abortDuringToken.runId);
    tokenGate.resolve('late-token');
    expect(store.localTurn(abortDuringToken.sessionRowId)!.status).toBe('aborted');

    // 3. Partial usage metrics (premiumRequests only, aiCredits null) + invalid metrics (null)
    const partialLaunch = seedTurn(store, 602);
    supervisor.enqueue(partialLaunch);
    await waitFor(() => !supervisor.isLive(partialLaunch.sessionRowId));
    expect(store.sessions(partialLaunch.runId)[0]!.usage).toEqual({ aiCredits: null, premiumRequests: 2 });

    // 4. Cleanup failures (disconnect/forceStop reject) and SDK TimeoutError from sendAndWait
    const flakyFactory: LocalClientFactory = async () => ({
      async start() {},
      async forceStop() {
        throw new Error('forceStop failed');
      },
      async createSession() {
        fakeSessionCounter += 1;
        return {
          sessionId: `sdk-session-${fakeSessionCounter}`,
          on: () => () => {},
          async sendAndWait() {
            throw new DOMException('SDK sendAndWait timed out', 'TimeoutError');
          },
          async abort() {
            throw new Error('abort failed');
          },
          async disconnect() {
            throw new Error('disconnect failed');
          },
          rpc: { usage: { getMetrics: async () => null } },
        };
      },
    });
    const flakySupervisor = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: flakyFactory,
      now: () => (clock.now += 10),
    });
    const timeoutLaunch = seedTurn(store, 603);
    flakySupervisor.enqueue(timeoutLaunch);
    await waitFor(() => !flakySupervisor.isLive(timeoutLaunch.sessionRowId));
    expect(store.localTurn(timeoutLaunch.sessionRowId)!.status).toBe('timed_out');
    expect(store.localTurn(timeoutLaunch.sessionRowId)!.errorCode).toBe('LOCAL_SESSION_TIMEOUT');

    // 5. Invalid (non-object) metrics yield null usage without failing turn
    const invalidMetricsFactory = createFakeClientFactory({ autoComplete: true, metrics: 'not-an-object' }).factory;
    const supervisor3 = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: invalidMetricsFactory,
      now: () => (clock.now += 10),
    });
    const invalidMetricsLaunch = seedTurn(store, 604);
    supervisor3.enqueue(invalidMetricsLaunch);
    await waitFor(() => !supervisor3.isLive(invalidMetricsLaunch.sessionRowId));
    expect(store.localTurn(invalidMetricsLaunch.sessionRowId)!.status).toBe('completed');
    expect(store.sessions(invalidMetricsLaunch.runId)[0]!.usageSource).toBeNull();
    // 6. Abort while createClient() is still in flight still force-stops the late client
    const clientGate = Promise.withResolvers<LocalSdkClient>();
    let lateForceStopped = false;
    const lateClientSupervisor = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: () => clientGate.promise,
      now: () => (clock.now += 10),
    });
    const abortDuringCreate = seedTurn(store, 605);
    lateClientSupervisor.enqueue(abortDuringCreate);
    await waitFor(() => store.localTurn(abortDuringCreate.sessionRowId)!.status === 'running');
    await lateClientSupervisor.abortForRun(abortDuringCreate.runId);
    clientGate.resolve({
      async start() {},
      async forceStop() {
        lateForceStopped = true;
      },
      async createSession() {
        throw new Error('should not createSession');
      },
    });
    await waitFor(() => lateForceStopped);
    expect(store.localTurn(abortDuringCreate.sessionRowId)!.status).toBe('aborted');
  });

  it('prevents unhandled rejections when sendAndWait or start rejects after abort/timeout, and stops late-settling start() without racing', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const { store, clock, activityIngest } = createTestStore();

      // 1. sendAndWait rejects after abortForRun
      const { factory: abortFactory, handles: abortHandles } = createFakeClientFactory();
      const abortSupervisor = createLocalSessionSupervisor({
        store,
        activityIngest,
        createClient: abortFactory,
        now: () => (clock.now += 10),
      });
      const abortLaunch = seedTurn(store, 701);
      abortSupervisor.enqueue(abortLaunch);
      await waitFor(() => abortHandles.length === 1 && abortHandles[0]!.sendPrompt !== null);
      await abortSupervisor.abortForRun(abortLaunch.runId);
      abortHandles[0]!.fail(new Error('late sendAndWait rejection after abort'));

      // 2. sendAndWait rejects after timeout
      const { factory: timeoutFactory, handles: timeoutHandles } = createFakeClientFactory();
      const timeoutSupervisor = createLocalSessionSupervisor({
        store,
        activityIngest,
        createClient: timeoutFactory,
        turnTimeoutMs: 30,
        now: () => (clock.now += 10),
      });
      const timeoutLaunch = seedTurn(store, 702);
      timeoutSupervisor.enqueue(timeoutLaunch);
      await waitFor(() => !timeoutSupervisor.isLive(timeoutLaunch.sessionRowId));
      timeoutHandles[0]!.fail(new Error('late sendAndWait rejection after timeout'));

      // 3. client.start() rejects after abortForRun (must not call forceStop while spawning or leak unhandled rejection)
      const rejectingStartGate = Promise.withResolvers<void>();
      let rejectingStartCalled = false;
      let rejectingStartForceStops = 0;
      const rejectingStartSupervisor = createLocalSessionSupervisor({
        store,
        activityIngest,
        createClient: async () => ({
          start: () => {
            rejectingStartCalled = true;
            return rejectingStartGate.promise;
          },
          async forceStop() {
            rejectingStartForceStops += 1;
          },
          async createSession() {
            throw new Error('should not createSession');
          },
        }),
        now: () => (clock.now += 10),
      });
      const startRejectLaunch = seedTurn(store, 703);
      rejectingStartSupervisor.enqueue(startRejectLaunch);
      await waitFor(() => rejectingStartCalled);
      await rejectingStartSupervisor.abortForRun(startRejectLaunch.runId);
      expect(rejectingStartForceStops).toBe(0);
      rejectingStartGate.reject(new Error('late start rejection after abort'));

      // 4. client.start() resolves after abortForRun -> forceStop called only on late settlement (not raced while spawning)
      const resolvingStartGate = Promise.withResolvers<void>();
      let resolvingStartCalled = false;
      let resolvingStartForceStops = 0;
      const resolvingStartSupervisor = createLocalSessionSupervisor({
        store,
        activityIngest,
        createClient: async () => ({
          start: () => {
            resolvingStartCalled = true;
            return resolvingStartGate.promise;
          },
          async forceStop() {
            resolvingStartForceStops += 1;
          },
          async createSession() {
            throw new Error('should not createSession');
          },
        }),
        now: () => (clock.now += 10),
      });
      const startResolveLaunch = seedTurn(store, 704);
      resolvingStartSupervisor.enqueue(startResolveLaunch);
      await waitFor(() => resolvingStartCalled);
      await resolvingStartSupervisor.abortForRun(startResolveLaunch.runId);
      expect(resolvingStartForceStops).toBe(0);
      resolvingStartGate.resolve();
      await waitFor(() => resolvingStartForceStops === 1);

      // Flush macrotasks so any unhandledRejection would surface
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('skips delta events, throttles heartbeats, batches writes atomically, and avoids premature Turn ended on intermediate tool turns', async () => {
    const { store, clock, activityIngest } = createTestStore();
    const { factory, handles } = createFakeClientFactory();

    const atomicSpy = vi.spyOn(store, 'atomic');
    const updateTurnSpy = vi.spyOn(store, 'updateLocalTurn');
    const updateSessionSpy = vi.spyOn(store, 'updateSession');

    const supervisor = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: factory,
      now: () => clock.now,
    });

    // Part 1: multi-iteration tool-calling turn with deltas + heartbeat throttling
    const launch = seedTurn(store, 801);
    supervisor.enqueue(launch);
    await waitFor(() => handles.length === 1 && handles[0]!.sendPrompt !== null);
    const handle = handles[0]!;

    atomicSpy.mockClear();
    updateTurnSpy.mockClear();
    updateSessionSpy.mockClear();

    // High-frequency delta events must perform ZERO SQLite writes
    clock.now += 10_000;
    handle.emit({ type: 'assistant.message_delta', data: { deltaContent: 'hi' } });
    handle.emit({ type: 'assistant.reasoning_delta', data: { deltaContent: 'thinking' } });
    handle.emit({ type: 'assistant.tool_call_delta', data: {} });
    handle.emit({ type: 'assistant.streaming_delta', data: {} });
    handle.emit({ type: 'custom.delta', data: {} });
    expect(updateTurnSpy).not.toHaveBeenCalled();
    expect(updateSessionSpy).not.toHaveBeenCalled();
    expect(atomicSpy).not.toHaveBeenCalled();

    // Non-delta event after >= 5_000 ms emits ONE batched atomic heartbeat
    handle.emit({ type: 'session.info', data: {} });
    expect(atomicSpy).toHaveBeenCalledTimes(1);
    expect(updateTurnSpy).toHaveBeenCalledTimes(1);
    expect(updateSessionSpy).toHaveBeenCalledTimes(1);

    // Subsequent non-delta non-activity events within < 5_000 ms are throttled (0 writes)
    clock.now += 1_000;
    handle.emit({ type: 'session.info', data: {} });
    handle.emit({ type: 'assistant.turn_end', data: { turnId: 't0' } });
    expect(atomicSpy).toHaveBeenCalledTimes(1);

    // Multi-step tool-calling loop: intermediate assistant.turn_end and tool-requesting assistant.message must NOT emit Turn ended
    clock.now += 100;
    handle.emit({ type: 'assistant.turn_start', data: { turnId: 't1' } });
    handle.emit({
      type: 'assistant.message',
      data: { content: '', toolRequests: [{ toolCallId: 'tc1', name: 'edit' }] },
    });
    handle.emit({ type: 'tool.execution_start', data: { toolName: 'edit' } });
    handle.emit({ type: 'assistant.turn_end', data: { turnId: 't1' } });
    handle.emit({ type: 'assistant.turn_start', data: { turnId: 't2' } });
    handle.emit({ type: 'tool.execution_start', data: { toolName: 'powershell' } });
    handle.emit({ type: 'assistant.turn_end', data: { turnId: 't2' } });

    // Before turn completes, Turn ended must NOT have been recorded
    const midActivity = store.activity(launch.runId, 50).reverse();
    expect(midActivity.map((a) => [a.kind, a.label])).toEqual([
      ['turn_started', 'Turn started'],
      ['tool', 'Edited files'],
      ['tool', 'Ran a command'],
    ]);

    handle.finish();
    await waitFor(() => !supervisor.isLive(launch.sessionRowId));

    const finalActivity = store.activity(launch.runId, 50).reverse();
    expect(finalActivity.map((a) => [a.kind, a.label])).toEqual([
      ['turn_started', 'Turn started'],
      ['tool', 'Edited files'],
      ['tool', 'Ran a command'],
      ['turn_ended', 'Turn ended'],
    ]);

    // Part 2: concluding root assistant.message (multi-chunk) emits Turn ended once and is not duplicated on completion
    const launch2 = seedTurn(store, 802);
    supervisor.enqueue(launch2);
    await waitFor(() => handles.length === 2 && handles[1]!.sendPrompt !== null);
    const handle2 = handles[1]!;

    handle2.emit({ type: 'assistant.turn_start', data: { turnId: 't1' } });
    handle2.emit({ type: 'assistant.message', data: { content: 'chunk0', chunkIndex: 0, chunkCount: 2 } });
    expect(store.activity(launch2.runId, 50).map((a) => a.kind)).toEqual(['turn_started']);

    handle2.emit({ type: 'assistant.message', data: { content: 'chunk1', chunkIndex: 1, chunkCount: 2 } });
    expect(store.activity(launch2.runId, 50).reverse().map((a) => [a.kind, a.label])).toEqual([
      ['turn_started', 'Turn started'],
      ['turn_ended', 'Turn ended'],
    ]);

    handle2.finish();
    await waitFor(() => !supervisor.isLive(launch2.sessionRowId));
    expect(store.activity(launch2.runId, 50).reverse().map((a) => [a.kind, a.label])).toEqual([
      ['turn_started', 'Turn started'],
      ['turn_ended', 'Turn ended'],
    ]);
  });

  it('bounds wedged getMetrics() RPC with timeout and abort signal without leaking unhandled rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const { store, clock, activityIngest } = createTestStore();

      // 1. Wedged getMetrics() times out cleanly and turn completes without usage; late rejection is swallowed
      const wedgedMetrics1 = Promise.withResolvers<unknown>();
      const { factory: timeoutFactory } = createFakeClientFactory({
        autoComplete: true,
        metrics: () => wedgedMetrics1.promise,
      });
      const timeoutSupervisor = createLocalSessionSupervisor({
        store,
        activityIngest,
        createClient: timeoutFactory,
        metricsTimeoutMs: 30,
        now: () => (clock.now += 10),
      });
      const launch1 = seedTurn(store, 901);
      timeoutSupervisor.enqueue(launch1);
      await waitFor(() => !timeoutSupervisor.isLive(launch1.sessionRowId));
      expect(store.localTurn(launch1.sessionRowId)!.status).toBe('completed');
      expect(store.sessions(launch1.runId)[0]!.usageSource).toBeNull();
      wedgedMetrics1.reject(new Error('late metrics rejection after timeout'));

      // 2. Abort during wedged getMetrics() aborts immediately instead of hanging until metrics timeout
      const wedgedMetrics2 = Promise.withResolvers<unknown>();
      let metricsCalled = false;
      const { factory: abortFactory } = createFakeClientFactory({
        autoComplete: true,
        metrics: () => {
          metricsCalled = true;
          return wedgedMetrics2.promise;
        },
      });
      const abortSupervisor = createLocalSessionSupervisor({
        store,
        activityIngest,
        createClient: abortFactory,
        metricsTimeoutMs: 60_000,
        now: () => (clock.now += 10),
      });
      const launch2 = seedTurn(store, 902);
      abortSupervisor.enqueue(launch2);
      await waitFor(() => metricsCalled);
      await abortSupervisor.abortForRun(launch2.runId);
      expect(store.localTurn(launch2.sessionRowId)!.status).toBe('aborted');
      expect(store.sessions(launch2.runId)[0]!.providerState).toBe('cancelled');
      wedgedMetrics2.reject(new Error('late metrics rejection after abort'));

      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('enforces the turn deadline during bootstrap (copilotToken and client.start) and frees the concurrency slot for queued turns', async () => {
    const { store, clock, activityIngest } = createTestStore();
    const neverToken = Promise.withResolvers<string>();
    const neverStart = Promise.withResolvers<void>();
    let clientCalls = 0;

    const { factory: normalFactory, handles } = createFakeClientFactory({ autoComplete: true });
    const supervisor = createLocalSessionSupervisor({
      store,
      activityIngest,
      maxConcurrent: 1,
      turnTimeoutMs: 40,
      now: () => (clock.now += 10),
      createClient: async (opts) => {
        clientCalls += 1;
        if (clientCalls === 1) {
          return {
            start: () => neverStart.promise,
            async forceStop() {},
            async createSession() {
              throw new Error('should not createSession');
            },
          };
        }
        return normalFactory(opts);
      },
    });

    // 1. Stalled copilotToken() times out within turnTimeoutMs and releases the slot to the queued turn
    const stalledTokenTurn = seedTurn(store, 910, { copilotToken: () => neverToken.promise });
    const stalledStartTurn = seedTurn(store, 911);
    const queuedHealthyTurn = seedTurn(store, 912);

    supervisor.enqueue(stalledTokenTurn);
    supervisor.enqueue(stalledStartTurn);
    supervisor.enqueue(queuedHealthyTurn);

    await waitFor(
      () =>
        !supervisor.isLive(stalledTokenTurn.sessionRowId) &&
        !supervisor.isLive(stalledStartTurn.sessionRowId) &&
        !supervisor.isLive(queuedHealthyTurn.sessionRowId),
    );

    expect(store.localTurn(stalledTokenTurn.sessionRowId)!.status).toBe('timed_out');
    expect(store.localTurn(stalledTokenTurn.sessionRowId)!.errorCode).toBe('LOCAL_SESSION_TIMEOUT');
    expect(store.sessions(stalledTokenTurn.runId)[0]!.providerState).toBe('timed_out');

    expect(store.localTurn(stalledStartTurn.sessionRowId)!.status).toBe('timed_out');
    expect(store.localTurn(stalledStartTurn.sessionRowId)!.errorCode).toBe('LOCAL_SESSION_TIMEOUT');
    expect(store.sessions(stalledStartTurn.runId)[0]!.providerState).toBe('timed_out');

    // 3rd queued turn ran once the stalled bootstrap slots freed up
    expect(store.localTurn(queuedHealthyTurn.sessionRowId)!.status).toBe('completed');
    expect(handles).toHaveLength(1);
  });

  it('captures best-effort SDK usage and cost checkpoints on failed, timed-out, and owner-aborted sessions without stalling on wedged teardown metrics', async () => {
    const { store, clock, activityIngest } = createTestStore();
    const { factory, handles } = createFakeClientFactory({
      metrics: {
        aiCreditsStatus: 'complete',
        totalNanoAiu: 1_500_000_000,
        totalPremiumRequestCost: 2,
      },
    });
    const supervisor = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: factory,
      maxConcurrent: 3,
      turnTimeoutMs: 50,
      metricsTimeoutMs: 40,
      now: () => (clock.now += 10),
    });

    // 1. Failed turn after session creation
    const failedTurn = seedTurn(store, 920);
    supervisor.enqueue(failedTurn);
    await waitFor(() => handles.length === 1 && handles[0]!.sendPrompt !== null);
    handles[0]!.fail(new Error('model crashed mid-turn'));
    await waitFor(() => !supervisor.isLive(failedTurn.sessionRowId));

    expect(store.localTurn(failedTurn.sessionRowId)!.status).toBe('failed');
    expect(store.sessions(failedTurn.runId)[0]!.usageSource).toBe('sdk');
    expect(store.sessions(failedTurn.runId)[0]!.usage).toEqual({ aiCredits: 1.5, premiumRequests: 2 });
    expect(store.costCheckpoints(failedTurn.runId)).toHaveLength(1);
    expect(store.costCheckpoints(failedTurn.runId)[0]!.usage).toEqual({ aiCredits: 1.5, premiumRequests: 2 });

    // 2. Timed-out turn after session creation
    const timedOutTurn = seedTurn(store, 921);
    supervisor.enqueue(timedOutTurn);
    await waitFor(() => !supervisor.isLive(timedOutTurn.sessionRowId));

    expect(store.localTurn(timedOutTurn.sessionRowId)!.status).toBe('timed_out');
    expect(store.sessions(timedOutTurn.runId)[0]!.usageSource).toBe('sdk');
    expect(store.sessions(timedOutTurn.runId)[0]!.usage).toEqual({ aiCredits: 1.5, premiumRequests: 2 });
    expect(store.costCheckpoints(timedOutTurn.runId)).toHaveLength(1);

    // 3. Owner-aborted turn after session creation
    const abortSupervisor = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: factory,
      turnTimeoutMs: 60_000,
      metricsTimeoutMs: 40,
      now: () => (clock.now += 10),
    });
    const abortedTurn = seedTurn(store, 922);
    abortSupervisor.enqueue(abortedTurn);
    await waitFor(() => handles.length === 3 && handles[2]!.sendPrompt !== null);
    await abortSupervisor.abortForRun(abortedTurn.runId);

    expect(store.localTurn(abortedTurn.sessionRowId)!.status).toBe('aborted');
    expect(store.sessions(abortedTurn.runId)[0]!.providerState).toBe('cancelled');
    expect(store.sessions(abortedTurn.runId)[0]!.usageSource).toBe('sdk');
    expect(store.sessions(abortedTurn.runId)[0]!.usage).toEqual({ aiCredits: 1.5, premiumRequests: 2 });
    expect(store.costCheckpoints(abortedTurn.runId)).toHaveLength(1);

    // 4. Hanging getMetrics() during abort teardown bounds cleanly via metricsTimeoutMs without stalling shutdown
    const wedgedTeardown = Promise.withResolvers<unknown>();
    const { factory: wedgedFactory, handles: wedgedHandles } = createFakeClientFactory({
      metrics: () => wedgedTeardown.promise,
    });
    const wedgedSupervisor = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: wedgedFactory,
      turnTimeoutMs: 60_000,
      metricsTimeoutMs: 30,
      now: () => (clock.now += 10),
    });
    const wedgedTurn = seedTurn(store, 923);
    wedgedSupervisor.enqueue(wedgedTurn);
    await waitFor(() => wedgedHandles.length === 1 && wedgedHandles[0]!.sendPrompt !== null);
    await wedgedSupervisor.abortForRun(wedgedTurn.runId);

    expect(store.localTurn(wedgedTurn.sessionRowId)!.status).toBe('aborted');
    expect(store.sessions(wedgedTurn.runId)[0]!.usageSource).toBeNull();
    expect(store.costCheckpoints(wedgedTurn.runId)).toHaveLength(0);
    wedgedTeardown.reject(new Error('late teardown metrics error'));
  });

  it('marks enqueued local sessions as providerState queued while waiting for a concurrency slot, then in_progress when started', async () => {
    const { store, clock, activityIngest } = createTestStore();
    const { factory, handles } = createFakeClientFactory();
    const supervisor = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: factory,
      maxConcurrent: 2,
      now: () => (clock.now += 10),
    });

    const turn1 = seedTurn(store, 930);
    const turn2 = seedTurn(store, 931);
    const turn3 = seedTurn(store, 932);

    supervisor.enqueue(turn1);
    supervisor.enqueue(turn2);
    supervisor.enqueue(turn3);

    await waitFor(() => handles.length === 2 && handles.every((h) => h.sendPrompt !== null));

    expect(store.sessions(turn1.runId)[0]!.providerState).toBe('in_progress');
    expect(store.sessions(turn2.runId)[0]!.providerState).toBe('in_progress');
    expect(store.sessions(turn3.runId)[0]!.providerState).toBe('queued');

    // Free slot 1 -> turn3 transitions from 'queued' to 'in_progress'
    handles[0]!.finish();
    await waitFor(() => handles.length === 3 && handles[2]!.sendPrompt !== null);
    expect(store.sessions(turn3.runId)[0]!.providerState).toBe('in_progress');

    handles[1]!.finish();
    handles[2]!.finish();
    await waitFor(() => !supervisor.isLive(turn2.sessionRowId) && !supervisor.isLive(turn3.sessionRowId));
  });

  it('separates guard-rejected calls from runtime tool errors and trips tool_error / permission_denied circuit breakers (Review Focus #1)', async () => {
    const { store, clock, bus, activityIngest } = createTestStore();
    const { factory, handles } = createFakeClientFactory();
    const logs: unknown[] = [];
    const supervisor = createLocalSessionSupervisor({
      store,
      createClient: factory,
      activityIngest,
      maxConsecutiveToolFailures: 5,
      maxConsecutivePermissionDenials: 5,
      log: (entry) => logs.push(entry),
      now: () => (clock.now += 10),
    });

    // 1. A single guard-rejected git push does NOT increment runtime tool failures; session succeeds
    const turn1 = seedTurn(store, 940);
    const busEvents1: ActivityStreamMessage[] = [];
    bus.subscribe(turn1.runId, (m) => busEvents1.push(m));
    supervisor.enqueue({ ...turn1, promptSummary: 'Plan issue #940' });
    await waitFor(() => handles.length === 1 && handles[0]!.sendPrompt !== null);

    const h1 = handles[0]!;
    h1.emit({ type: 'tool.execution_start', data: { toolCallId: 'tc-push', toolName: 'powershell' } });
    expect(h1.sessionConfig.onPermissionRequest({ kind: 'shell', toolCallId: 'tc-push', fullCommandText: 'git push' })).toMatchObject({ kind: 'reject' });
    h1.emit({ type: 'tool.execution_complete', data: { toolCallId: 'tc-push', toolName: 'powershell', success: false, error: { code: 'denied', message: 'Blocked' } } });
    // 4 runtime failures (below threshold 5) + 1 success resets counter
    for (let i = 0; i < 4; i += 1) {
      h1.emit({ type: 'tool.execution_start', data: { toolCallId: `rt-${i}`, toolName: 'powershell' } });
      h1.emit({ type: 'tool.execution_complete', data: { toolCallId: `rt-${i}`, toolName: 'powershell', success: false, error: { code: 'failure', message: 'exit 1' } } });
    }
    h1.emit({ type: 'tool.execution_start', data: { toolCallId: 'rt-ok', toolName: 'powershell' } });
    h1.emit({ type: 'tool.execution_complete', data: { toolCallId: 'rt-ok', toolName: 'powershell', success: true, result: { content: 'ok' } } });
    h1.emit({ type: 'assistant.message', data: { content: 'All done!' } });
    h1.finish();
    await waitFor(() => !supervisor.isLive(turn1.sessionRowId));

    const t1 = store.localTurn(turn1.sessionRowId)!;
    expect(t1.status).toBe('completed');
    expect(t1.failureCategory).toBeNull();
    expect(t1.toolCallCount).toBe(6);
    expect(t1.failedToolCount).toBe(4);
    expect(t1.lastOutputExcerpt).toContain('All done!');
    expect(busEvents1.some((m) => m.type === 'event' && m.event.category === 'permission')).toBe(true);
    expect(busEvents1.some((m) => m.type === 'event' && m.event.category === 'message')).toBe(true);

    // 2. One native permission-orchestrator internal error trips tool_error immediately without retry
    const turn2 = seedTurn(store, 941);
    supervisor.enqueue(turn2);
    await waitFor(() => handles.length === 2 && handles[1]!.sendPrompt !== null);
    handles[1]!.emit({ type: 'tool.execution_start', data: { toolCallId: 'tc-bug', toolName: 'powershell' } });
    handles[1]!.emit({
      type: 'tool.execution_complete',
      data: {
        toolCallId: 'tc-bug',
        toolName: 'powershell',
        success: false,
        error: { code: 'failure', message: 'native tool permission flow failed: permission orchestrator internal error' },
      },
    });
    await waitFor(() => !supervisor.isLive(turn2.sessionRowId));
    expect(store.localTurn(turn2.sessionRowId)).toMatchObject({
      status: 'failed',
      failureCategory: 'tool_error',
      retryCount: 0,
    });
    expect(store.localTurn(turn2.sessionRowId)!.errorDetail).toContain('permission orchestrator internal error');

    // 3. 5 consecutive guard policy denials trip permission_denied immediately without retry
    const turn3 = seedTurn(store, 942);
    supervisor.enqueue(turn3);
    await waitFor(() => handles.length === 3 && handles[2]!.sendPrompt !== null);
    for (let i = 0; i < 5; i += 1) {
      handles[2]!.sessionConfig.onPermissionRequest({ kind: 'mcp', toolCallId: `mcp-${i}` });
    }
    await waitFor(() => !supervisor.isLive(turn3.sessionRowId));
    expect(store.localTurn(turn3.sessionRowId)).toMatchObject({
      status: 'failed',
      failureCategory: 'permission_denied',
      retryCount: 0,
    });
    expect(logs.length).toBeGreaterThan(0);
  });

  it('retries transient startup and mid-turn failures with backoff on the same session row, respects prepareRetry, and cancels during backoff (Review Focus #3 & #5)', async () => {
    const { store, clock, activityIngest } = createTestStore();
    let startupCalls = 0;
    const { factory: baseFactory, handles } = createFakeClientFactory();
    const flakyFactory: LocalClientFactory = async (opts) => {
      startupCalls += 1;
      if (startupCalls === 1) throw new Error('ECONNRESET spawn failed');
      return baseFactory(opts);
    };

    const supervisor = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: flakyFactory,
      maxTransientRetries: 2,
      retryBackoffMs: [5, 10],
      now: () => (clock.now += 10),
    });

    // 1. Transient startup error retries automatically even without prepareRetry and succeeds on attempt 2
    const tStart = seedTurn(store, 950, { passKind: 'planner_fix' });
    supervisor.enqueue(tStart);
    await waitFor(() => handles.length === 1 && handles[0]!.sendPrompt !== null);
    handles[0]!.finish();
    await waitFor(() => !supervisor.isLive(tStart.sessionRowId));
    expect(store.localTurn(tStart.sessionRowId)).toMatchObject({ status: 'completed', retryCount: 1 });
    expect(store.sessions(tStart.runId)).toHaveLength(1);
    expect(store.activityEvents(tStart.runId).some((e) => e.sdkType === 'supervisor.retry')).toBe(true);

    // 2. Non-recoverable MODEL_UNAVAILABLE fails immediately with zero retries
    const tModel = seedTurn(store, 951);
    supervisor.enqueue(tModel);
    await waitFor(() => handles.length === 2 && handles[1]!.sendPrompt !== null);
    handles[1]!.fail(new Error('Execution failed: Model "gpt-4.1" is not available.'));
    await waitFor(() => !supervisor.isLive(tModel.sessionRowId));
    expect(store.localTurn(tModel.sessionRowId)).toMatchObject({
      status: 'failed',
      failureCategory: 'startup',
      errorCode: 'MODEL_UNAVAILABLE',
      retryCount: 0,
    });

    // 3. Mid-turn process_exit retries ONLY when prepareRetry is provided (Review Focus #5)
    const prepareRetry = vi.fn(async () => {});
    const tWithPrep = seedTurn(store, 952);
    supervisor.enqueue({ ...tWithPrep, prepareRetry });
    await waitFor(() => handles.length === 3 && handles[2]!.sendPrompt !== null);
    const exitErr = Object.assign(new Error('Child process exited unexpectedly with code 137'), { exitCode: 137, signal: 'SIGKILL' });
    handles[2]!.fail(exitErr);
    await waitFor(() => handles.length === 4 && handles[3]!.sendPrompt !== null);
    expect(prepareRetry).toHaveBeenCalledOnce();
    handles[3]!.finish();
    await waitFor(() => !supervisor.isLive(tWithPrep.sessionRowId));
    expect(store.localTurn(tWithPrep.sessionRowId)).toMatchObject({ status: 'completed', retryCount: 1 });

    // Without prepareRetry (e.g., resolve_conflicts), process_exit records exitCode/signal and does NOT retry
    const tNoPrep = seedTurn(store, 953, { role: 'resolver', passKind: 'resolve_conflicts' });
    supervisor.enqueue(tNoPrep);
    await waitFor(() => handles.length === 5 && handles[4]!.sendPrompt !== null);
    handles[4]!.fail(exitErr);
    await waitFor(() => !supervisor.isLive(tNoPrep.sessionRowId));
    expect(store.localTurn(tNoPrep.sessionRowId)).toMatchObject({
      status: 'failed',
      failureCategory: 'process_exit',
      exitCode: 137,
      exitSignal: 'SIGKILL',
      retryCount: 0,
    });

    // 4. Aborting during retry backoff cancels immediately without starting another attempt (Review Focus #3)
    const slowBackoffSup = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: async () => { throw new Error('ECONNRESET spawn failed'); },
      maxTransientRetries: 2,
      retryBackoffMs: [60_000, 60_000],
      now: () => (clock.now += 10),
    });
    const tBackoff = seedTurn(store, 954);
    slowBackoffSup.enqueue(tBackoff);
    await waitFor(() => store.activityEvents(tBackoff.runId).some((e) => e.sdkType === 'supervisor.retry'));
    await slowBackoffSup.abortForRun(tBackoff.runId);
    expect(store.localTurn(tBackoff.sessionRowId)?.status).toBe('aborted');
  });

  it('aborts stalled sessions via heartbeat watchdog and redacts secrets from events and logs (Review Focus #4)', async () => {
    const { store, clock, activityIngest } = createTestStore();
    const { factory, handles } = createFakeClientFactory();
    const secretToken = 'ghu_LiveEphemeralSecretToken999888777';
    const logged: unknown[] = [];
    const supervisor = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: factory,
      stallTimeoutMs: 60,
      maxTransientRetries: 0,
      log: (entry) => logged.push(entry),
      now: () => (clock.now += 10),
    });

    // 1. Stall watchdog aborts silent session with failureCategory = 'stalled'
    const tStall = seedTurn(store, 960, { copilotToken: async () => secretToken });
    supervisor.enqueue(tStall);
    await waitFor(() => !supervisor.isLive(tStall.sessionRowId), 2_000);
    expect(store.localTurn(tStall.sessionRowId)).toMatchObject({
      status: 'failed',
      failureCategory: 'stalled',
      errorCode: 'LOCAL_SESSION_STALLED',
    });

    // 2. Secret redaction across tool results, errors, and logs
    const tRedact = seedTurn(store, 961, { copilotToken: async () => secretToken });
    supervisor.enqueue(tRedact);
    await waitFor(() => handles.length === 2 && handles[1]!.sendPrompt !== null);
    const h = handles[1]!;
    for (let i = 0; i < 2; i += 1) {
      h.emit({
        type: 'tool.execution_complete',
        data: {
          toolCallId: `c-${i}`,
          toolName: 'powershell',
          success: true,
          result: { content: `output ${i} leaked ${secretToken} and ghp_1234567890abcdefghijklmnop` },
        },
      });
    }
    h.fail(new Error(`boom with ${secretToken} and Authorization: Bearer secret-jwt-value`));
    await waitFor(() => !supervisor.isLive(tRedact.sessionRowId));

    const events = store.activityEvents(tRedact.runId);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(secretToken);
    expect(serialized).not.toContain('ghp_1234567890');
    expect(serialized).toContain('[REDACTED]');
    expect(events.filter((e) => e.sdkType === 'tool.execution_complete')).toHaveLength(2);
    expect(events.some((e) => e.sdkType === 'supervisor.error')).toBe(true);
    expect(store.localTurn(tRedact.sessionRowId)!.errorDetail).not.toContain(secretToken);
    expect(store.localTurn(tRedact.sessionRowId)!.errorDetail).not.toContain('secret-jwt-value');
    expect(JSON.stringify(logged)).not.toContain(secretToken);
  });

  it('covers 5-tool-failure circuit breaker, prepareRetry errors, auth/orchestrator errors, managed approval, and oversized detail truncation', async () => {
    const { store, clock, activityIngest } = createTestStore();
    const { factory, handles } = createFakeClientFactory();
    const supervisor = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: factory,
      maxTransientRetries: 2,
      retryBackoffMs: [1, 1],
      maxConsecutiveToolFailures: 5,
      log: () => {
        throw new Error('logger failure is ignored');
      },
      now: () => (clock.now += 10),
    });

    // 1. 5 consecutive runtime tool failures trip LOCAL_TOOL_ERROR_LOOP
    const tLoop = seedTurn(store, 970);
    supervisor.enqueue({ ...tLoop, promptSummary: 'Implement feature #970' });
    await waitFor(() => handles.length === 1 && handles[0]!.sendPrompt !== null);
    const h1 = handles[0]!;
    expect(h1.sessionConfig.onPermissionRequest({ kind: 'read', path: 'README.md', toolCallId: 'r1' })).toEqual({ kind: 'approve-once' });
    expect(h1.sessionConfig.onPermissionRequest({ kind: 'shell', fullCommandText: 'npm test', managedApprovalRequired: true, toolCallId: 'm1' })).toEqual({ kind: 'no-result' });
    h1.emit({ type: 'tool.execution_start', data: { toolCallId: 'big', toolName: 'view', arguments: { path: 'x'.repeat(4_500) } } });
    h1.emit({ type: 'tool.execution_complete', data: { toolCallId: 'big', toolName: 'view', success: true, result: { ok: true } } });
    h1.emit({ type: 'tool.execution_complete', data: { success: true } });
    h1.emit({ type: 'tool.execution_complete', data: { success: false, error: { code: 'denied' } } });
    for (let i = 0; i < 5; i += 1) {
      h1.emit({ type: 'tool.execution_start', data: { toolCallId: `f-${i}`, toolName: 'powershell' } });
      h1.emit({ type: 'tool.execution_complete', data: { toolCallId: `f-${i}`, toolName: 'powershell', success: false, error: i === 4 ? undefined : `cmd failed ${i}` } });
    }
    await waitFor(() => !supervisor.isLive(tLoop.sessionRowId));
    expect(store.localTurn(tLoop.sessionRowId)).toMatchObject({
      status: 'failed',
      failureCategory: 'tool_error',
      errorCode: 'LOCAL_TOOL_ERROR_LOOP',
    });
    const loopEvents = store.activityEvents(tLoop.runId);
    expect(loopEvents.some((e) => e.sdkType === 'supervisor.prompt')).toBe(true);
    const bigToolStart = loopEvents.find((e) => e.sdkType === 'tool.execution_start' && e.payload['toolCallId'] === 'big');
    expect(String(bigToolStart?.payload['argumentsSummary'])).toMatch(/x{100}/);
    expect(String(bigToolStart?.payload['argumentsSummary']).length).toBeLessThan(4_500);

    // 2. prepareRetry error fails cleanly without looping
    const tPrepFail = seedTurn(store, 971);
    supervisor.enqueue({
      ...tPrepFail,
      prepareRetry: async () => {
        throw new Error('git reset --hard failed');
      },
    });
    await waitFor(() => handles.length === 2 && handles[1]!.sendPrompt !== null);
    handles[1]!.fail(Object.assign(new Error('process exited'), { exitCode: 1 }));
    await waitFor(() => !supervisor.isLive(tPrepFail.sessionRowId));
    expect(store.localTurn(tPrepFail.sessionRowId)).toMatchObject({
      status: 'failed',
      retryCount: 1,
    });

    // 3. Auth error from SDK message & native orchestrator error thrown directly
    const tAuth = seedTurn(store, 972);
    supervisor.enqueue(tAuth);
    await waitFor(() => handles.length === 3 && handles[2]!.sendPrompt !== null);
    handles[2]!.fail(new Error('HTTP 401 unauthorized token expired'));
    await waitFor(() => !supervisor.isLive(tAuth.sessionRowId));
    expect(store.localTurn(tAuth.sessionRowId)).toMatchObject({
      status: 'failed',
      failureCategory: 'auth',
      errorCode: 'COPILOT_REAUTH_REQUIRED',
    });

    const tOrch = seedTurn(store, 973);
    supervisor.enqueue(tOrch);
    await waitFor(() => handles.length === 4 && handles[3]!.sendPrompt !== null);
    handles[3]!.fail(new Error('native tool permission flow failed: unexpected response'));
    await waitFor(() => !supervisor.isLive(tOrch.sessionRowId));
    expect(store.localTurn(tOrch.sessionRowId)).toMatchObject({
      status: 'failed',
      failureCategory: 'tool_error',
      errorCode: 'LOCAL_PERMISSION_ORCHESTRATOR_ERROR',
    });

    // 4. ApiFailure AUTH_REQUIRED & ACCESS_DENIED classify as 'auth'
    const tApiAuth = seedTurn(store, 974, {
      copilotToken: async () => { throw new ApiFailure('AUTH_REQUIRED'); },
    });
    supervisor.enqueue(tApiAuth);
    await waitFor(() => !supervisor.isLive(tApiAuth.sessionRowId));
    expect(store.localTurn(tApiAuth.sessionRowId)).toMatchObject({
      status: 'failed',
      failureCategory: 'auth',
      errorCode: 'AUTH_REQUIRED',
    });
  });

  it('addresses PR review hardening: takeover-removed queued abort, failed forceStop blocks retry, transport retries, and retried attempt cost checkpoints', async () => {
    const { db, store, clock, activityIngest } = createTestStore();

    // 1. Thread 2: queued session deleted before abortForRun (ownership hydration) does not reject or block remaining aborts
    const { factory: fQ, handles: hQ } = createFakeClientFactory();
    const supQ = createLocalSessionSupervisor({ store, activityIngest, createClient: fQ, maxConcurrent: 1, now: () => (clock.now += 10) });
    const q1 = seedTurn(store, 980);
    const q2 = seedTurn(store, 981);
    const q3 = seedTurn(store, 982);
    supQ.enqueue(q1);
    supQ.enqueue(q2);
    supQ.enqueue(q3);
    await waitFor(() => hQ.length === 1 && hQ[0]!.sendPrompt !== null);
    // Simulate hydration deleting q2's run_sessions row (cascading run_local_turns)
    db.prepare('DELETE FROM run_sessions WHERE id = ?').run(q2.sessionRowId);
    await expect(supQ.abortForRun(q2.runId)).resolves.toBeUndefined();
    await expect(supQ.abortAll()).resolves.toBeUndefined();
    expect(store.localTurn(q3.sessionRowId)?.status).toBe('aborted');

    // 2. Thread 3: failed forceStop during retry teardown refuses prepareRetry and fails safely with LOCAL_CLEANUP_FAILED
    const { factory: baseF3, handles: h3 } = createFakeClientFactory();
    const failingForceStopFactory: LocalClientFactory = async (opts) => {
      const client = await baseF3(opts);
      return {
        ...client,
        forceStop: async () => { throw new Error('EPERM cannot kill child'); },
      };
    };
    const sup3 = createLocalSessionSupervisor({
      store, activityIngest, createClient: failingForceStopFactory, maxTransientRetries: 2, retryBackoffMs: [1, 1], now: () => (clock.now += 10),
    });
    const prepNeverCalled = vi.fn(async () => {});
    const t3 = seedTurn(store, 983);
    sup3.enqueue({ ...t3, prepareRetry: prepNeverCalled });
    await waitFor(() => h3.length === 1 && h3[0]!.sendPrompt !== null);
    h3[0]!.fail(Object.assign(new Error('Child process exited unexpectedly'), { exitCode: 1 }));
    await waitFor(() => !sup3.isLive(t3.sessionRowId));
    expect(prepNeverCalled).not.toHaveBeenCalled();
    expect(h3).toHaveLength(1);
    expect(store.localTurn(t3.sessionRowId)).toMatchObject({
      status: 'failed',
      failureCategory: 'process_exit',
      errorCode: 'LOCAL_CLEANUP_FAILED',
    });

    // 3. Thread 7 & Thread 9: startup ETIMEDOUT retries, mid-turn ECONNRESET retries with prepareRetry AND preserves failed attempt's SDK usage checkpoint!
    let startAttempts = 0;
    const { factory: baseF7, handles: h7 } = createFakeClientFactory({
      metrics: { aiCreditsStatus: 'complete', totalNanoAiu: 2_000_000_000, totalPremiumRequestCost: 1 },
    });
    const transportFactory: LocalClientFactory = async (opts) => {
      startAttempts += 1;
      if (startAttempts === 1) throw Object.assign(new Error('connect ETIMEDOUT 1.2.3.4:443'), { code: 'ETIMEDOUT' });
      return baseF7(opts);
    };
    const sup7 = createLocalSessionSupervisor({
      store, activityIngest, createClient: transportFactory, maxTransientRetries: 2, retryBackoffMs: [1, 1], now: () => (clock.now += 10),
    });
    const prepTransport = vi.fn(async () => {});
    const t7 = seedTurn(store, 984);
    sup7.enqueue({ ...t7, prepareRetry: prepTransport });
    // Attempt 1 failed startup ETIMEDOUT -> retried into handle 0; fail handle 0 mid-turn with ECONNRESET -> retried into handle 1!
    await waitFor(() => h7.length === 1 && h7[0]!.sendPrompt !== null);
    h7[0]!.fail(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
    await waitFor(() => h7.length === 2 && h7[1]!.sendPrompt !== null);
    h7[1]!.finish();
    await waitFor(() => !sup7.isLive(t7.sessionRowId));
    expect(prepTransport).toHaveBeenCalledOnce();
    expect(store.localTurn(t7.sessionRowId)).toMatchObject({ status: 'completed', retryCount: 2 });
    // Both failed attempt (session 1) AND final attempt (session 2) SDK usage checkpoints persisted!
    const checkpoints = store.costCheckpoints(t7.runId);
    expect(checkpoints).toHaveLength(2);
    expect(new Set(checkpoints.map((c) => c.sourceId)).size).toBe(2);

    // 4. Round-2 PR review tests:
    // (a) Full PEM key >200 chars in permission target redacted before truncation (Thread 3)
    // (b) 4,000 NUL control chars (~24KB JSON) bounded to <=16KB payload_json instead of dropped (Thread 6)
    // (c) session.error SDK event persisted as an error-level event (Thread 8)
    const { factory: f9, handles: h9 } = createFakeClientFactory();
    const sup9 = createLocalSessionSupervisor({ store, activityIngest, createClient: f9, now: () => (clock.now += 10) });
    const t9 = seedTurn(store, 986);
    sup9.enqueue(t9);
    await waitFor(() => h9.length === 1 && h9[0]!.sendPrompt !== null);
    const pemCmd = `echo "-----BEGIN PRIVATE KEY-----\n${'K'.repeat(240)}\n-----END PRIVATE KEY-----"`;
    h9[0]!.sessionConfig.onPermissionRequest({ kind: 'shell', fullCommandText: pemCmd, toolCallId: 'pem-1' });
    h9[0]!.emit({ type: 'tool.execution_complete', data: { toolCallId: 'nul-1', toolName: 'powershell', success: true, result: '\u0000'.repeat(4_000) } });
    h9[0]!.emit({ type: 'session.error', data: { error: { code: 'SDK_ERR', message: 'SDK reported stream error' } } });
    h9[0]!.finish();
    await waitFor(() => !sup9.isLive(t9.sessionRowId));
    const events9 = store.activityEvents(t9.runId);
    expect(JSON.stringify(events9)).not.toContain('KKKKKK');
    const nulResult = events9.find((e) => e.sdkType === 'tool.execution_complete' && e.payload['toolCallId'] === 'nul-1');
    expect(nulResult?.payload['truncated']).toBe(true);
    expect(JSON.stringify(nulResult?.payload).length).toBeLessThanOrEqual(16_384);
    expect(events9.find((e) => e.sdkType === 'session.error')).toMatchObject({
      level: 1,
      payload: { errorCode: 'SDK_ERR', message: 'SDK reported stream error' },
    });

    // (d) client.start() rejecting after spawning still calls forceStop() and blocks retry if forceStop() fails (Thread 7)
    let startRejectForceStopped = 0;
    const startRejectFactory: LocalClientFactory = async () => ({
      start: async () => { throw Object.assign(new Error('connect ECONNRESET after spawn'), { code: 'ECONNRESET' }); },
      forceStop: async () => {
        startRejectForceStopped += 1;
        throw new Error('Cannot terminate child');
      },
      createSession: async () => { throw new Error('unused'); },
    });
    const supStart = createLocalSessionSupervisor({
      store, activityIngest, createClient: startRejectFactory, maxTransientRetries: 2, retryBackoffMs: [1, 1], now: () => (clock.now += 10),
    });
    const tStartFail = seedTurn(store, 987);
    supStart.enqueue(tStartFail);
    await waitFor(() => !supStart.isLive(tStartFail.sessionRowId));
    expect(startRejectForceStopped).toBe(1);
    expect(store.localTurn(tStartFail.sessionRowId)).toMatchObject({ status: 'failed', errorCode: 'LOCAL_CLEANUP_FAILED' });

    // (e) abortForRun() passes AbortSignal to prepareRetry and awaits its settlement before returning (Thread 2)
    const { factory: fPrep, handles: hPrep } = createFakeClientFactory();
    const supPrep = createLocalSessionSupervisor({
      store, activityIngest, createClient: fPrep, maxTransientRetries: 2, retryBackoffMs: [1, 1], now: () => (clock.now += 10),
    });
    let prepSignal: AbortSignal | null = null;
    let prepSettled = false;
    const prepGate = Promise.withResolvers<void>();
    const prepStarted = Promise.withResolvers<void>();
    const tPrepWait = seedTurn(store, 988);
    supPrep.enqueue({
      ...tPrepWait,
      prepareRetry: async (sig) => {
        prepSignal = sig;
        prepStarted.resolve();
        await prepGate.promise;
        prepSettled = true;
      },
    });
    await waitFor(() => hPrep.length === 1 && hPrep[0]!.sendPrompt !== null);
    hPrep[0]!.fail(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
    await prepStarted.promise;
    const abortPromise = supPrep.abortForRun(tPrepWait.runId);
    await new Promise((r) => setTimeout(r, 20));
    expect(prepSignal!.aborted).toBe(true);
    expect(prepSettled).toBe(false);
    expect(supPrep.isLive(tPrepWait.sessionRowId)).toBe(true);
    prepGate.resolve();
    await abortPromise;
    expect(prepSettled).toBe(true);
    expect(supPrep.isLive(tPrepWait.sessionRowId)).toBe(false);

    // (f) POSIX platform leaves built-in shell tools untouched without custom powershell override
    const { factory: fLinux, handles: hLinux } = createFakeClientFactory();
    const supLinux = createLocalSessionSupervisor({ store, activityIngest, createClient: fLinux, platform: 'linux', now: () => (clock.now += 10) });
    const tLinux = seedTurn(store, 989);
    supLinux.enqueue(tLinux);
    await waitFor(() => hLinux.length === 1 && hLinux[0]!.sendPrompt !== null);
    expect(hLinux[0]!.sessionConfig.availableTools).toEqual([
      'builtin:*',
      'custom:get_run_context',
      'custom:submit_plan',
      'custom:ask_requester',
      'custom:report_finding',
    ]);
    expect(hLinux[0]!.sessionConfig.tools?.map((t) => t.name)).toEqual([
      'get_run_context',
      'submit_plan',
      'ask_requester',
      'report_finding',
    ]);
    expect(hLinux[0]!.sessionConfig.excludedTools).toBeUndefined();
    hLinux[0]!.finish();
    await waitFor(() => !supLinux.isLive(tLinux.sessionRowId));
  });

  it('ingests full Copilot SDK events, sub-agent nesting, permissions, skills without raw content, retries, and flushed shell chunks via activityIngest', async () => {
    const { store, clock, bus, activityIngest } = createTestStore();
    const published: ActivityStreamMessage[] = [];
    const { factory, handles } = createFakeClientFactory({
      metrics: { aiCreditsStatus: 'complete', totalNanoAiu: 3_000_000_000, totalPremiumRequestCost: 2 },
    });

    const supervisor = createLocalSessionSupervisor({
      store,
      createClient: factory,
      activityIngest,
      now: () => (clock.now += 10),
    });

    const turn = seedTurn(store, 990, { role: 'implementer', pieceId: 'p1', passKind: 'implement_piece' });
    const unsub = bus.subscribe(turn.runId, (msg) => published.push(msg));
    supervisor.enqueue({ ...turn, promptSummary: 'Implement piece p1' });
    await waitFor(() => handles.length === 1 && handles[0]!.sendPrompt !== null);

    const h = handles[0]!;
    // Permission guard approve + reject
    expect(h.sessionConfig.onPermissionRequest({ kind: 'read', path: 'src/a.ts', toolCallId: 'perm-ok' })).toEqual({ kind: 'approve-once' });
    expect(h.sessionConfig.onPermissionRequest({ kind: 'url', url: 'https://evil.example', toolCallId: 'perm-deny' })).toMatchObject({ kind: 'reject' });

    // Full SDK event breadth
    h.emit({ type: 'assistant.turn_start', id: 'ev-turn-1', data: { turnId: 't1' } });
    h.emit({ type: 'assistant.intent', id: 'ev-intent-1', data: { intent: 'Explore codebase' } });
    h.emit({
      type: 'subagent.started',
      id: 'ev-sub-start',
      agentId: 'sub-agent-1',
      data: { toolCallId: 'sub-tc-1', agentName: 'explore', agentDisplayName: 'Explore codebase' },
    });
    h.emit({
      type: 'tool.execution_start',
      id: 'ev-nested-start',
      agentId: 'sub-agent-1',
      data: { toolCallId: 'nested-tc-1', parentToolCallId: 'sub-tc-1', toolName: 'grep', arguments: { pattern: 'foo' } },
    });
    h.emit({
      type: 'tool.execution_complete',
      id: 'ev-nested-done',
      agentId: 'sub-agent-1',
      data: { toolCallId: 'nested-tc-1', parentToolCallId: 'sub-tc-1', toolName: 'grep', success: true, result: 'src/a.ts:1' },
    });
    h.emit({
      type: 'subagent.completed',
      id: 'ev-sub-done',
      agentId: 'sub-agent-1',
      data: { toolCallId: 'sub-tc-1', agentName: 'explore', durationMs: 120, totalToolCalls: 1 },
    });
    h.emit({
      type: 'skill.invoked',
      id: 'ev-skill-1',
      data: { name: 'test-runner', path: '.copilot/skills/test-runner/SKILL.md', content: 'SECRET_RAW_SKILL_CONTENT_NEVER_STORE' },
    });
    h.emit({
      type: 'assistant.reasoning',
      id: 'ev-reason-1',
      data: { reasoningId: 'r1', content: 'Checking test assertions', encryptedContent: 'OPAQUE_ENC', reasoningOpaque: 'OPAQUE_RAW' },
    });
    h.emit({ type: 'session.compaction_start', id: 'ev-comp-1', data: { compactionAttemptId: 'cmp-1', trigger: 'auto' } });
    h.emit({ type: 'session.compaction_complete', id: 'ev-comp-2', data: { compactionAttemptId: 'cmp-1', success: true, tokensRemoved: 1200 } });
    h.emit({ type: 'session.warning', id: 'ev-warn-1', data: { warningType: 'context_near_limit', message: 'Approaching context limit' } });
    h.emit({ type: 'hook.start', id: 'ev-hook-1', data: { hookInvocationId: 'hk-1', hookType: 'pre_tool' } });
    h.emit({ type: 'hook.end', id: 'ev-hook-2', data: { hookInvocationId: 'hk-1', hookType: 'pre_tool', success: true } });
    h.emit({ type: 'session.usage_info', id: 'ev-usage-1', data: { currentTokens: 4200, tokenLimit: 128000 } });
    // Buffered shell output chunk that must flush on turn completion
    h.emit({ type: 'tool.shell_output', id: 'ev-sh-1', data: { toolCallId: 'sh-tc-1', stream: 'stdout', text: 'vitest passing...' } });
    // Dropped streaming delta must not persist
    h.emit({ type: 'assistant.message_delta', id: 'ev-delta-1', data: { deltaContent: 'partial' } });
    h.emit({ type: 'assistant.message', id: 'ev-msg-1', data: { content: 'Implemented piece p1.' } });

    h.finish();
    await waitFor(() => !supervisor.isLive(turn.sessionRowId));
    unsub();

    // Coarse run_activity entries are still maintained
    const coarse = store.activity(turn.runId, 20).map((a) => a.kind);
    expect(coarse).toContain('turn_started');
    expect(coarse).toContain('tool');
    expect(coarse).toContain('turn_ended');

    // Unified run_activity_events contains all normalized SDK + supervisor events
    const events = store.activityEvents(turn.runId, { minLevel: 'trace', limit: 200 });
    expect(events.some((e) => e.sdkType === 'subagent.started' && e.eventId === 'subagent:sub-tc-1')).toBe(true);
    expect(events.some((e) => e.sdkType === 'tool.execution_start' && e.parentEventId === 'subagent:sub-tc-1')).toBe(true);
    expect(events.some((e) => e.sdkType === 'tool.execution_complete' && e.parentEventId === 'subagent:sub-tc-1')).toBe(true);
    expect(events.some((e) => e.sdkType === 'subagent.completed' && e.eventId === 'subagent:sub-tc-1')).toBe(true);

    const skillEv = events.find((e) => e.sdkType === 'skill.invoked');
    expect(skillEv).toBeDefined();
    expect(skillEv!.category).toBe('skill');
    expect(JSON.stringify(skillEv!.payload)).not.toContain('SECRET_RAW_SKILL_CONTENT_NEVER_STORE');
    expect(skillEv!.payload['contentChars']).toBe('SECRET_RAW_SKILL_CONTENT_NEVER_STORE'.length);

    const reasonEv = events.find((e) => e.sdkType === 'assistant.reasoning');
    expect(reasonEv).toMatchObject({ category: 'reasoning', level: 4 });
    expect(JSON.stringify(reasonEv!.payload)).not.toContain('OPAQUE_ENC');
    expect(JSON.stringify(reasonEv!.payload)).not.toContain('OPAQUE_RAW');

    expect(events.some((e) => e.sdkType === 'assistant.intent' && e.category === 'message')).toBe(true);
    expect(events.some((e) => e.sdkType === 'session.compaction_start' && e.eventId === 'compaction:cmp-1')).toBe(true);
    expect(events.some((e) => e.sdkType === 'session.compaction_complete' && e.eventId === 'compaction:cmp-1')).toBe(true);
    expect(events.some((e) => e.sdkType === 'session.warning' && e.level === 2)).toBe(true);
    expect(events.some((e) => e.sdkType === 'hook.start' && e.eventId === 'hook:hk-1')).toBe(true);
    expect(events.some((e) => e.sdkType === 'hook.end' && e.eventId === 'hook:hk-1')).toBe(true);
    expect(events.some((e) => e.sdkType === 'session.usage_info' && e.category === 'usage')).toBe(true);
    expect(events.some((e) => e.sdkType === 'tool.shell_output' && e.level === 5 && JSON.stringify(e.payload).includes('vitest passing...'))).toBe(true);
    expect(events.some((e) => e.sdkType === 'assistant.message_delta')).toBe(false);

    // Permission approve (info) & reject (error/denied)
    expect(events.some((e) => e.category === 'permission' && e.level === 3 && e.status === 'succeeded')).toBe(true);
    expect(events.some((e) => e.category === 'permission' && e.level === 1 && e.status === 'denied')).toBe(true);

    // Supervisor prompt, usage, and completed status
    expect(events.some((e) => e.sdkType === 'supervisor.prompt' && e.category === 'message')).toBe(true);
    expect(events.some((e) => e.sdkType === 'supervisor.usage' && e.category === 'usage' && e.level === 4)).toBe(true);
    expect(events.some((e) => e.sdkType === 'supervisor.status' && e.status === 'succeeded')).toBe(true);

    // Bus received live publications matching persisted events
    expect(published.filter((m) => m.type === 'event').length).toBe(events.length);
  });

  it('flushes buffered shell output before marking turn completed and flushes late SDK events emitted during teardown unsubscribe', async () => {
    const { store, clock, activityIngest } = createTestStore();
    const { factory, handles } = createFakeClientFactory();

    let shellPresentWhenTurnCompleted = false;
    const origUpdateLocalTurn = store.updateLocalTurn.bind(store);
    const wrappedStore: RunStore = {
      ...store,
      updateLocalTurn(sessionRowId, patch) {
        if (patch.status === 'completed') {
          const rows = store.activityEvents(turn.runId, { minLevel: 'trace', limit: 100 });
          shellPresentWhenTurnCompleted = rows.some(
            (e) => e.sdkType === 'tool.shell_output' && JSON.stringify(e.payload).includes('before-complete'),
          );
        }
        return origUpdateLocalTurn(sessionRowId, patch);
      },
    };

    const lateClientFactory: LocalClientFactory = async (opts) => {
      const client = await factory(opts);
      return {
        ...client,
        async createSession(cfg) {
          const session = await client.createSession(cfg);
          return {
            ...session,
            on(listener) {
              const realUnsub = session.on(listener);
              return () => {
                // Simulate a late buffered SDK chunk arriving right as unsubscribe runs inside teardownAttempt().
                listener({
                  type: 'tool.shell_output',
                  id: 'ev-late-unsub',
                  data: { toolCallId: 'sh-late', stream: 'stdout', text: 'late-during-teardown' },
                });
                realUnsub();
              };
            },
          };
        },
      };
    };

    const supervisor = createLocalSessionSupervisor({
      store: wrappedStore,
      createClient: lateClientFactory,
      activityIngest,
      now: () => (clock.now += 10),
    });

    const turn = seedTurn(store, 991, { role: 'implementer', pieceId: 'p1', passKind: 'implement_piece' });
    supervisor.enqueue({ ...turn, promptSummary: 'Flush ordering check' });
    await waitFor(() => handles.length === 1 && handles[0]!.sendPrompt !== null);

    const h = handles[0]!;
    h.emit({
      type: 'tool.shell_output',
      id: 'ev-before-complete',
      data: { toolCallId: 'sh-order', stream: 'stdout', text: 'before-complete' },
    });
    h.finish();
    await waitFor(() => !supervisor.isLive(turn.sessionRowId));

    expect(shellPresentWhenTurnCompleted).toBe(true);
    const finalEvents = store.activityEvents(turn.runId, { minLevel: 'trace', limit: 100 });
    expect(
      finalEvents.some(
        (e) => e.sdkType === 'tool.shell_output' && JSON.stringify(e.payload).includes('late-during-teardown'),
      ),
    ).toBe(true);
  });

  it('deduplicates repeated SDK callbacks by delivery sourceVersion and flushes a single short shell line after 500ms while still running', async () => {
    const { store, activityIngest } = createTestStore();
    const { factory, handles } = createFakeClientFactory();

    const supervisor = createLocalSessionSupervisor({
      store,
      createClient: factory,
      activityIngest,
    });

    const turn = seedTurn(store, 992, { role: 'implementer', pieceId: 'p1', passKind: 'implement_piece' });
    supervisor.enqueue({ ...turn, promptSummary: 'Timed flush & dedup check' });
    await waitFor(() => handles.length === 1 && handles[0]!.sendPrompt !== null);

    const h = handles[0]!;
    // Repeated delivery of the same raw SDK event id produces only one persisted row
    const dupEvent = {
      id: 'sdk-dup-1',
      type: 'tool.execution_start',
      data: { toolCallId: 'tc-dup', toolName: 'powershell' },
    };
    h.emit(dupEvent);
    h.emit(dupEvent);

    // Emit one short shell line and do NOT finish the command yet
    h.emit({
      id: 'sdk-sh-single',
      type: 'tool.shell_output',
      data: { toolCallId: 'tc-dup', stream: 'stdout', text: 'single-line-output\n' },
    });

    await waitFor(
      () =>
        store
          .activityEvents(turn.runId, { minLevel: 'trace', limit: 100 })
          .some((e) => e.sdkType === 'tool.shell_output' && JSON.stringify(e.payload).includes('single-line-output')),
      2_000,
    );

    const midEvents = store.activityEvents(turn.runId, { minLevel: 'trace', limit: 100 });
    expect(midEvents.filter((e) => e.sdkType === 'tool.execution_start' && e.eventId === 'tool:tc-dup')).toHaveLength(1);
    expect(supervisor.isLive(turn.sessionRowId)).toBe(true);

    h.finish();
    await waitFor(() => !supervisor.isLive(turn.sessionRowId));
  });

  it('records warn supervisor.retry and circuit-breaker error events through activityIngest while preserving retry and watchdog behavior', async () => {
    const { store, clock, activityIngest } = createTestStore();
    let attempts = 0;
    const { factory: baseFactory, handles } = createFakeClientFactory();
    const flakyFactory: LocalClientFactory = async (opts) => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error('connect ECONNRESET'), { code: 'ECONNRESET' });
      return baseFactory(opts);
    };

    const supervisor = createLocalSessionSupervisor({
      store,
      createClient: flakyFactory,
      activityIngest,
      maxTransientRetries: 2,
      retryBackoffMs: [1, 1],
      maxConsecutiveToolFailures: 2,
      now: () => (clock.now += 10),
    });

    const turn = seedTurn(store, 991);
    supervisor.enqueue(turn);
    await waitFor(() => handles.length === 1 && handles[0]!.sendPrompt !== null);
    const h = handles[0]!;
    h.emit({ type: 'tool.shell_output', data: { toolCallId: 'sh-fail', stream: 'stderr', text: 'boom before fail' } });
    for (let i = 0; i < 2; i += 1) {
      h.emit({ type: 'tool.execution_start', data: { toolCallId: `bf-${i}`, toolName: 'powershell' } });
      h.emit({ type: 'tool.execution_complete', data: { toolCallId: `bf-${i}`, toolName: 'powershell', success: false, error: 'cmd failed' } });
    }
    await waitFor(() => !supervisor.isLive(turn.sessionRowId));

    expect(store.localTurn(turn.sessionRowId)).toMatchObject({
      status: 'failed',
      failureCategory: 'tool_error',
      errorCode: 'LOCAL_TOOL_ERROR_LOOP',
      retryCount: 1,
    });
    const events = store.activityEvents(turn.runId, { minLevel: 'trace', limit: 200 });
    expect(events.some((e) => e.sdkType === 'supervisor.retry' && e.level === 2 && e.category === 'lifecycle')).toBe(true);
    expect(events.some((e) => e.sdkType === 'tool.shell_output' && JSON.stringify(e.payload).includes('boom before fail'))).toBe(true);
    expect(events.some((e) => e.sdkType === 'supervisor.error' && e.level === 1 && e.category === 'error')).toBe(true);

    // Queued abort and recoverInterrupted emit supervisor events into activityIngest
    const { factory: fQ, handles: hQ } = createFakeClientFactory();
    const supQ = createLocalSessionSupervisor({
      store,
      createClient: fQ,
      activityIngest,
      maxConcurrent: 1,
      now: () => (clock.now += 10),
    });
    const tRun = seedTurn(store, 992);
    const tQueued = seedTurn(store, 993);
    supQ.enqueue(tRun);
    supQ.enqueue(tQueued);
    await waitFor(() => hQ.length === 1 && hQ[0]!.sendPrompt !== null);
    await supQ.abortForRun(tQueued.runId);
    expect(store.activityEvents(tQueued.runId, { minLevel: 'info' }).some((e) => e.sdkType === 'supervisor.status' && e.status === 'cancelled')).toBe(true);
    await supQ.abortForRun(tRun.runId);

    const tOrphan = seedTurn(store, 994);
    store.updateLocalTurn(tOrphan.sessionRowId, { status: 'running', startedAt: clock.now, heartbeatAt: clock.now });
    expect(supQ.recoverInterrupted()).toBe(1);
    expect(store.activityEvents(tOrphan.runId, { minLevel: 'error' }).some((e) => e.sdkType === 'supervisor.error' && e.payload['errorCode'] === 'LOCAL_SESSION_INTERRUPTED')).toBe(true);
  });

  it('restores each queued turn enqueue-time parent trace context when pump() starts the next turn', async () => {
    trace.disable();
    logs.disable();
    metrics.disable();
    propagation.disable();
    context.disable();

    const spanExporter = new InMemorySpanExporter();
    const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
      spanProcessors: [new SimpleSpanProcessor({ exporter: spanExporter })],
      instrumentations: [],
    });

    try {
      const { store, clock, activityIngest } = createTestStore();
      const { factory, handles } = createFakeClientFactory();
      const sup = createLocalSessionSupervisor({
        store,
        activityIngest,
        createClient: factory,
        maxConcurrent: 1,
        now: () => (clock.now += 10),
      });

      const turnA = seedTurn(store, 991);
      const turnB = seedTurn(store, 992);

      const tracer = trace.getTracer('local-sessions-test');
      const spanA = tracer.startSpan('test.enqueue_run_a', {}, ROOT_CONTEXT);
      const spanB = tracer.startSpan('test.enqueue_run_b', {}, ROOT_CONTEXT);

      context.with(trace.setSpan(ROOT_CONTEXT, spanA), () => {
        sup.enqueue(turnA);
      });
      await waitFor(() => handles.length === 1 && handles[0]!.sendPrompt !== null);

      context.with(trace.setSpan(ROOT_CONTEXT, spanB), () => {
        sup.enqueue(turnB);
      });
      // Turn B is queued while concurrency=1 slot is held by Turn A
      expect(handles).toHaveLength(1);

      handles[0]!.finish();
      await waitFor(() => handles.length === 2 && handles[1]!.sendPrompt !== null);
      handles[1]!.finish();
      await waitFor(() => !sup.isLive(turnA.sessionRowId) && !sup.isLive(turnB.sessionRowId));

      spanA.end();
      spanB.end();

      const sessionSpans = spanExporter.getFinishedSpans().filter((s) => s.name === 'run.session');
      const sessionSpanA = sessionSpans.find((s) => s.attributes['run.id'] === turnA.runId);
      const sessionSpanB = sessionSpans.find((s) => s.attributes['run.id'] === turnB.runId);
      expect(sessionSpanA).toBeDefined();
      expect(sessionSpanB).toBeDefined();

      expect(sessionSpanA!.spanContext().traceId).toBe(spanA.spanContext().traceId);
      expect(sessionSpanA!.parentSpanContext?.spanId).toBe(spanA.spanContext().spanId);

      expect(sessionSpanB!.spanContext().traceId).toBe(spanB.spanContext().traceId);
      expect(sessionSpanB!.spanContext().traceId).not.toBe(spanA.spanContext().traceId);
      expect(sessionSpanB!.parentSpanContext?.spanId).toBe(spanB.spanContext().spanId);
      expect(sessionSpanB!.parentSpanContext?.spanId).not.toBe(sessionSpanA!.spanContext().spanId);
    } finally {
      await telemetry.shutdown();
      trace.disable();
      logs.disable();
      metrics.disable();
      propagation.disable();
      context.disable();
    }
  });

  it('wires Open Plugin config, read-only plugin permission root, role-scoped factory tools, turn provenance, Loaded agent status event, and non-retryable AGENT_QUESTION escalation', async () => {
    const { store, clock, bus: activityBus, activityIngest } = createTestStore();
    const { factory, handles } = createFakeClientFactory();
    const supervisor = createLocalSessionSupervisor({
      store,
      createClient: factory,
      activityIngest,
      platform: 'linux',
      maxTransientRetries: 2,
      retryBackoffMs: [1, 1],
      now: () => (clock.now += 10),
    });

    // 1. Planner turn wires factory-planner Open Plugin, read-only pluginDir, planner tools, DB provenance, and activity status event
    const phaseAgent = resolvePhaseAgent('planner_initial');
    const workspace = makeTempDir('factory-local-plugin-');
    const launch = seedTurn(store, 990, {
      workspacePath: workspace,
      passKind: 'planner_initial',
      role: 'planner',
    });
    const streamMessages: ActivityStreamMessage[] = [];
    const unsub = activityBus.subscribe(launch.runId, (msg) => streamMessages.push(msg));

    supervisor.enqueue({
      ...launch,
      agent: phaseAgent,
      toolContext: {
        issueNumber: 990,
        issueTitle: 'Wire Open Plugins',
        repository: 'org/repo',
        planSummary: null,
      },
    });

    await waitFor(() => handles.length === 1 && handles[0]!.sendPrompt !== null);
    const hPlanner = handles[0]!;

    expect(hPlanner.sessionConfig.enableConfigDiscovery).toBe(false);
    expect(hPlanner.sessionConfig.enableSkills).toBe(true);
    expect(hPlanner.sessionConfig.pluginDirectories).toEqual([phaseAgent.pluginDir]);
    expect(hPlanner.sessionConfig.skillDirectories).toEqual([phaseAgent.skillDir]);
    expect(hPlanner.sessionConfig.agent).toBe(phaseAgent.sdkAgentId);
    expect(hPlanner.sessionConfig.customAgents).toEqual([phaseAgent.customAgent]);
    expect(hPlanner.sessionConfig.availableTools).toEqual([
      'builtin:*',
      'custom:get_run_context',
      'custom:submit_plan',
      'custom:ask_requester',
      'custom:report_finding',
    ]);
    expect(hPlanner.sessionConfig.tools?.map((t) => t.name)).toEqual([
      'get_run_context',
      'submit_plan',
      'ask_requester',
      'report_finding',
    ]);

    // Permission guard allows read inside pluginDir, rejects write inside pluginDir
    const pluginFile = join(phaseAgent.pluginDir, 'plugin.json');
    expect(hPlanner.sessionConfig.onPermissionRequest({ kind: 'read', path: pluginFile })).toEqual({
      kind: 'approve-once',
    });
    expect(hPlanner.sessionConfig.onPermissionRequest({ kind: 'write', path: pluginFile })).toMatchObject({
      kind: 'reject',
    });

    // Verify run_local_turns persists agent provenance with script basenames only (no host paths)
    const turnRow = store.localTurn(launch.sessionRowId)!;
    const expectedScriptNames = phaseAgent.scripts.map((s) => s.name);
    expect(turnRow.agentPackage).toBe(phaseAgent.packageName);
    expect(turnRow.agentName).toBe(phaseAgent.agentName);
    expect(turnRow.agentSkills).toEqual([...phaseAgent.skills]);
    expect(turnRow.agentScripts).toEqual(expectedScriptNames);
    for (const name of turnRow.agentScripts) {
      expect(name).not.toContain('/');
      expect(name).not.toContain('\\');
    }

    // Verify Loaded agent status event in unified activity stream has exact summary, detail, and basename-only payload
    const loadedEvent = store
      .activityEvents(launch.runId)
      .find((e) => e.sdkType === 'supervisor.status' && e.payload['agentName'] === phaseAgent.agentName);
    expect(loadedEvent).toBeDefined();
    expect(loadedEvent!.payload['summary']).toBe(
      `Loaded agent ${phaseAgent.agentName} (${phaseAgent.packageName})`,
    );
    expect(loadedEvent!.payload['detail']).toBe(
      `skills: ${phaseAgent.skills.join(', ')} · scripts: ${expectedScriptNames.join(', ')}`,
    );
    expect(loadedEvent!.payload['agentPackage']).toBe(phaseAgent.packageName);
    expect(loadedEvent!.payload['agentSkills']).toEqual([...phaseAgent.skills]);
    expect(loadedEvent!.payload['agentScripts']).toEqual(expectedScriptNames);
    expect(JSON.stringify(loadedEvent!.payload)).not.toContain(phaseAgent.pluginDir);
    expect(streamMessages.some((m) => m.type === 'event' && m.event.seq === loadedEvent!.seq)).toBe(true);

    // Verify get_run_context tool returns provided context
    const ctxTool = hPlanner.sessionConfig.tools!.find((t) => t.name === 'get_run_context')!;
    const ctxResult = await ctxTool.handler({});
    expect(ctxResult.resultType).toBe('success');
    expect(ctxResult.textResultForLlm).toContain('Wire Open Plugins');

    hPlanner.finish();
    await waitFor(() => !supervisor.isLive(launch.sessionRowId));
    unsub();

    // 2. Role-scoped tool sets for reviewer (submit_review) and implementer/merger (report_progress)
    const tReview = seedTurn(store, 991, {
      passKind: 'review_piece',
      role: 'reviewer',
      pieceId: 'p1',
    });
    supervisor.enqueue(tReview);
    await waitFor(() => handles.length === 2 && handles[1]!.sendPrompt !== null);
    expect(handles[1]!.sessionConfig.agent).toBe('reviewer');
    expect(handles[1]!.sessionConfig.availableTools).toEqual([
      'builtin:*',
      'custom:get_run_context',
      'custom:submit_review',
      'custom:ask_requester',
      'custom:report_finding',
    ]);
    handles[1]!.finish();
    await waitFor(() => !supervisor.isLive(tReview.sessionRowId));

    // 3. Invoking ask_requester aborts turn cleanly with errorCode: 'AGENT_QUESTION', formatted question in errorNote, and retryCount === 0 (never calls prepareRetry)
    const prepareRetry = vi.fn(async () => {});
    const tAsk = seedTurn(store, 992, {
      passKind: 'implement_piece',
      role: 'implementer',
      pieceId: 'p1',
    });
    store.appendRevision(tAsk.runId, planOf({
      summary: 'Approved summary for fallback toolContext',
      pieces: [
        { id: 'p1', title: 'Piece', scope: 'scope', acceptanceChecks: ['passes'], dependsOn: [] },
      ],
    }));
    store.decideRevision(tAsk.runId, 1, 'approve', null);
    supervisor.enqueue({ ...tAsk, prepareRetry });
    await waitFor(() => handles.length === 3 && handles[2]!.sendPrompt !== null);
    const hAsk = handles[2]!;
    expect(hAsk.sessionConfig.agent).toBe('implementer');
    expect(hAsk.sessionConfig.availableTools).toEqual([
      'builtin:*',
      'custom:get_run_context',
      'custom:report_progress',
      'custom:ask_requester',
      'custom:report_finding',
    ]);

    const progressTool = hAsk.sessionConfig.tools!.find((t) => t.name === 'report_progress')!;
    const progressRes = await progressTool.handler({ status: 'Running parser unit tests' });
    expect(progressRes.resultType).toBe('success');
    expect(store.activity(tAsk.runId, 20).map((a) => a.label)).toContain('Running parser unit tests');

    const askTool = hAsk.sessionConfig.tools!.find((t) => t.name === 'ask_requester')!;
    const askRes = await askTool.handler({
      question: 'Should we keep the legacy endpoint?',
      choices: ['Keep with deprecation header', 'Remove immediately'],
    });
    expect(askRes.resultType).toBe('success');
    await waitFor(() => !supervisor.isLive(tAsk.sessionRowId));

    expect(prepareRetry).not.toHaveBeenCalled();
    expect(handles).toHaveLength(3);
    expect(hAsk.aborted).toBe(true);
    const askTurn = store.localTurn(tAsk.sessionRowId)!;
    expect(askTurn.status).toBe('failed');
    expect(askTurn.errorCode).toBe('AGENT_QUESTION');
    expect(askTurn.retryCount).toBe(0);
    expect(askTurn.errorNote).toContain('Should we keep the legacy endpoint?');
    expect(askTurn.errorNote).toContain('1. Keep with deprecation header');
    expect(askTurn.errorNote).toContain('2. Remove immediately');
  });

  it('records submit_plan validation outcomes on the unified tool completion event', async () => {
    const { store, clock, activityIngest } = createTestStore();
    const { factory, handles } = createFakeClientFactory();
    const supervisor = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: factory,
      now: () => (clock.now += 10),
    });
    const turn = seedTurn(store, 989);
    supervisor.enqueue(turn);
    await waitFor(() => handles.length === 1 && handles[0]!.sendPrompt !== null);

    const submitPlan = handles[0]!.sessionConfig.tools!.find((t) => t.name === 'submit_plan')!;
    const result = await submitPlan.handler({});
    handles[0]!.emit({
      type: 'tool.execution_complete',
      data: { toolCallId: 'plan-1', toolName: 'submit_plan', success: true, result: { content: result.textResultForLlm } },
    });
    handles[0]!.finish();
    await waitFor(() => !supervisor.isLive(turn.sessionRowId));

    const recorded = store.activityEvents(turn.runId).filter((e) => e.payload['toolName'] === 'submit_plan');
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.sdkType).toBe('tool.execution_complete');
    expect(JSON.parse(String(recorded[0]!.payload['detail']))).toMatchObject({
      accepted: false,
      problem: 'PLAN_FILE_MISSING',
    });
  });

  it('redacts active copilotToken from factory-tools activity events, activity summary, and error_note while preserving report_finding envelope summary', async () => {
    const { store, clock, bus: activityBus, activityIngest } = createTestStore();
    const { factory, handles } = createFakeClientFactory();
    const supervisor = createLocalSessionSupervisor({
      store,
      createClient: factory,
      activityIngest,
      platform: 'linux',
      maxTransientRetries: 0,
      now: () => (clock.now += 10),
    });

    // Use an opaque token (no ghu_/ghp_ prefix) so static regex redaction cannot catch it;
    // only knownSecrets redaction in local-sessions.ts can strip it.
    const opaqueCopilotToken = 'tid=live-copilot-secret-999888777;sig=deadbeef123456';

    // 1. report_finding: redacts copilotToken from payload_json, activityBus, and run_activity,
    //    AND preserves formatted envelope payload.summary ('Out-of-scope finding in ...', <= 240 chars)
    const tFinding = seedTurn(store, 993, {
      passKind: 'implement_piece',
      role: 'implementer',
      pieceId: 'p1',
      copilotToken: async () => opaqueCopilotToken,
    });
    const findingBusMessages: ActivityStreamMessage[] = [];
    const unsubFinding = activityBus.subscribe(tFinding.runId, (msg) => findingBusMessages.push(msg));
    supervisor.enqueue(tFinding);
    await waitFor(() => handles.length === 1 && handles[0]!.sendPrompt !== null);
    const hFinding = handles[0]!;

    const findingTool = hFinding.sessionConfig.tools!.find((t) => t.name === 'report_finding')!;
    const longFindingSummary = `Leaked token ${opaqueCopilotToken} in legacy auth helper ${'details '.repeat(35)}`.trim();
    const findingRes = await findingTool.handler({
      path: 'src/legacy/auth.ts',
      summary: longFindingSummary,
      suggestion: `Strip ${opaqueCopilotToken} from headers before logging.`,
    });
    expect(findingRes.resultType).toBe('success');

    // Also test an opaque token straddling the 200-char activity cutoff AND 240-char MAX_SUMMARY_CHARS boundary:
    // redaction MUST happen before truncation so no token prefix ever leaks into run_activity or activity events.
    const prefixPad = 'x'.repeat(150);
    const cutoffStraddlingSummary = `${prefixPad} ${opaqueCopilotToken} tail`;
    const straddleRes = await findingTool.handler({
      path: 'src/legacy/auth.ts',
      summary: cutoffStraddlingSummary,
      suggestion: 'Remove token from error context.',
    });
    expect(straddleRes.resultType).toBe('success');

    hFinding.finish();
    await waitFor(() => !supervisor.isLive(tFinding.sessionRowId));
    unsubFinding();

    const findingEvents = store.activityEvents(tFinding.runId);
    const activityJson = JSON.stringify(store.activity(tFinding.runId, 20));
    expect(JSON.stringify(findingEvents)).not.toContain(opaqueCopilotToken);
    expect(JSON.stringify(findingEvents)).not.toContain('live-copilot-secret');
    expect(JSON.stringify(findingBusMessages)).not.toContain(opaqueCopilotToken);
    expect(JSON.stringify(findingBusMessages)).not.toContain('live-copilot-secret');
    expect(activityJson).not.toContain(opaqueCopilotToken);
    expect(activityJson).not.toContain('live-copilot-secret');

    const findingEvent = findingEvents.find(
      (e) => e.sdkType === 'supervisor.status' && e.payload['toolName'] === 'report_finding',
    );
    expect(findingEvent).toBeDefined();
    const envelopeSummary = String(findingEvent!.payload['summary']);
    expect(envelopeSummary).toMatch(/^Out-of-scope finding in src\/legacy\/auth\.ts: /);
    expect(envelopeSummary.length).toBeLessThanOrEqual(240);
    expect(envelopeSummary).toContain('[REDACTED]');
    expect(String(findingEvent!.payload['findingSummary'])).toContain('[REDACTED]');
    expect(String(findingEvent!.payload['findingSummary'])).not.toContain(opaqueCopilotToken);
    expect(String(findingEvent!.payload['suggestion'])).toContain('[REDACTED]');
    expect(String(findingEvent!.payload['suggestion'])).not.toContain(opaqueCopilotToken);

    // 2. ask_requester: redacts copilotToken from question & choices in run_activity_events,
    //    activityBus, and run_local_turns.error_note / error_detail
    const tAsk = seedTurn(store, 994, {
      passKind: 'implement_piece',
      role: 'implementer',
      pieceId: 'p1',
      copilotToken: async () => opaqueCopilotToken,
    });
    const askBusMessages: ActivityStreamMessage[] = [];
    const unsubAsk = activityBus.subscribe(tAsk.runId, (msg) => askBusMessages.push(msg));
    supervisor.enqueue(tAsk);
    await waitFor(() => handles.length === 2 && handles[1]!.sendPrompt !== null);
    const hAsk = handles[1]!;

    const askTool = hAsk.sessionConfig.tools!.find((t) => t.name === 'ask_requester')!;
    const askRes = await askTool.handler({
      question: `Should we rotate ${opaqueCopilotToken} now?`,
      choices: [`Rotate ${opaqueCopilotToken} immediately`, 'Defer rotation'],
    });
    expect(askRes.resultType).toBe('success');
    await waitFor(() => !supervisor.isLive(tAsk.sessionRowId));
    unsubAsk();

    const askEvents = store.activityEvents(tAsk.runId);
    expect(JSON.stringify(askEvents)).not.toContain(opaqueCopilotToken);
    expect(JSON.stringify(askBusMessages)).not.toContain(opaqueCopilotToken);

    const askStatusEvent = askEvents.find(
      (e) => e.sdkType === 'supervisor.status' && e.payload['toolName'] === 'ask_requester',
    );
    expect(askStatusEvent).toBeDefined();
    expect(String(askStatusEvent!.payload['summary'])).toContain('[REDACTED]');
    expect(String(askStatusEvent!.payload['question'])).toContain('[REDACTED]');
    expect(askStatusEvent!.payload['choices']).toEqual([
      'Rotate [REDACTED] immediately',
      'Defer rotation',
    ]);

    const askTurn = store.localTurn(tAsk.sessionRowId)!;
    expect(askTurn.status).toBe('failed');
    expect(askTurn.errorCode).toBe('AGENT_QUESTION');
    expect(askTurn.errorNote).toContain('[REDACTED]');
    expect(askTurn.errorNote).not.toContain(opaqueCopilotToken);
    expect(askTurn.errorDetail).not.toContain(opaqueCopilotToken);
  });

  it('bounds oversized or control-char-heavy factory-tools extras in fitConsolePayload while preserving envelope summary, and guards sanitizeConsoleExtra against unsafe keys and circular references', async () => {
    const { store, clock, activityIngest } = createTestStore();
    const { factory, handles } = createFakeClientFactory();
    const supervisor = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: factory,
      platform: 'linux',
      maxTransientRetries: 0,
      now: () => (clock.now += 10),
    });

    // 1. Direct factory-tools payloads (ask_requester & report_finding) whose control-char-heavy extra
    //    exceeds 16KB in JSON are bounded to <= 16_000 chars with summary intact and truncated: true
    const tPersist = seedTurn(store, 995, {
      passKind: 'implement_piece',
      role: 'implementer',
      pieceId: 'p1',
    });

    const askSummary = 'Asked requester: Should we keep the legacy endpoint?';
    const rawAskPayload: Record<string, unknown> = {
      ...sanitizeConsoleExtra(
        {
          tool: 'ask_requester',
          question: `Q${'\u0000'.repeat(2_000)}`,
          choices: Array.from({ length: 4 }, (_, i) => `C${i}${'\u0000'.repeat(1_000)}`),
          escalated: true,
        },
        (text) => text,
      ),
      summary: askSummary,
      toolName: 'ask_requester',
    };
    expect(Buffer.byteLength(JSON.stringify(rawAskPayload), 'utf8')).toBeGreaterThan(16_384);

    const boundedAsk = fitConsolePayload(rawAskPayload);
    expect(JSON.stringify(boundedAsk).length).toBeLessThanOrEqual(16_000);
    expect(boundedAsk['summary']).toBe(askSummary);
    expect(boundedAsk['toolName']).toBe('ask_requester');
    expect(boundedAsk['truncated']).toBe(true);
    expect(boundedAsk['question']).toBeUndefined();
    expect(boundedAsk['choices']).toBeUndefined();

    const findingSummary = 'Out-of-scope finding in src/legacy/auth.ts: Legacy header parser issue';
    const rawFindingPayload: Record<string, unknown> = {
      ...sanitizeConsoleExtra(
        {
          tool: 'report_finding',
          path: 'src/legacy/auth.ts',
          findingSummary: `F${'\u0000'.repeat(2_000)}`,
          suggestion: `S${'\u0000'.repeat(2_000)}`,
          count: 1,
          limit: 20,
        },
        (text) => text,
      ),
      summary: findingSummary,
      toolName: 'report_finding',
    };
    expect(Buffer.byteLength(JSON.stringify(rawFindingPayload), 'utf8')).toBeGreaterThan(16_384);

    const boundedFinding = fitConsolePayload(rawFindingPayload);
    expect(JSON.stringify(boundedFinding).length).toBeLessThanOrEqual(16_000);
    expect(boundedFinding['summary']).toBe(findingSummary);
    expect(boundedFinding['toolName']).toBe('report_finding');
    expect(boundedFinding['truncated']).toBe(true);
    expect(boundedFinding['findingSummary']).toBeUndefined();
    expect(boundedFinding['suggestion']).toBeUndefined();

    // The stored finding keeps toolName, which the run-wide finding cap counts by
    expect(store.countRunFindings(tPersist.runId)).toBe(0);
    activityIngest.record({
      runId: tPersist.runId, pieceId: 'p1', sessionRowId: tPersist.sessionRowId, runtimeSource: 'factory_managed',
      eventId: 'supervisor:bounded-finding', sdkType: 'supervisor.status', category: 'lifecycle', level: 3, status: 'info',
      title: findingSummary, payload: boundedFinding, occurredAt: clock.now,
    });
    expect(store.activityEvents(tPersist.runId, { minLevel: 'trace' }).map(({ payload }) => payload['toolName']))
      .toEqual(['report_finding']);
    expect(store.countRunFindings(tPersist.runId)).toBe(1);

    // Fallback: if summary itself exceeds 16_000 chars even after dropping extras, fitConsolePayload still bounds it
    const hugeSummary = fitConsolePayload({ summary: '\u0000'.repeat(4_000) });
    expect(JSON.stringify(hugeSummary).length).toBeLessThanOrEqual(16_000);
    expect(hugeSummary['truncated']).toBe(true);

    // 2. End-to-end supervisor flow: oversized control-char extra on Loaded agent + max-size control-char ask_requester
    const baseAgent = resolvePhaseAgent('implement_piece');
    const oversizedAgent = {
      ...baseAgent,
      skills: Array.from({ length: 6 }, (_, i) => `skill-${i}-${'\u0000'.repeat(600)}`),
    };
    supervisor.enqueue({ ...tPersist, agent: oversizedAgent });
    await waitFor(() => handles.length === 1 && handles[0]!.sendPrompt !== null);
    const h = handles[0]!;

    const askTool = h.sessionConfig.tools!.find((t) => t.name === 'ask_requester')!;
    const askRes = await askTool.handler({
      question: `Need decision:${'\u0000'.repeat(980)}`,
      choices: Array.from({ length: 6 }, (_, i) => `Opt ${i}:${'\u0000'.repeat(190)}`),
    });
    expect(askRes.resultType).toBe('success');
    await waitFor(() => !supervisor.isLive(tPersist.sessionRowId));

    const events = store.activityEvents(tPersist.runId, { minLevel: 'trace' });
    for (const event of events) {
      expect(JSON.stringify(event.payload).length).toBeLessThanOrEqual(16_384);
    }
    const loadedEvent = events.find(
      (e) =>
        e.sdkType === 'supervisor.status' &&
        String(e.payload['summary']).startsWith(`Loaded agent ${baseAgent.agentName}`),
    );
    expect(loadedEvent).toBeDefined();
    expect(loadedEvent!.payload['summary']).toBe(
      `Loaded agent ${baseAgent.agentName} (${baseAgent.packageName})`,
    );
    expect(loadedEvent!.payload['truncated']).toBe(true);
    expect(loadedEvent!.payload['agentSkills']).toBeUndefined();

    const liveAskEvent = events.find(
      (e) =>
        e.sdkType === 'supervisor.status' &&
        e.payload['toolName'] === 'ask_requester' &&
        String(e.payload['summary']).startsWith('Asked requester: Need decision:'),
    );
    expect(liveAskEvent).toBeDefined();

    // 3. sanitizeConsoleExtra strips prototype-polluting keys and breaks circular references while keeping shared DAGs
    const sharedLeaf = { note: 'keep-me' };
    const circular: Record<string, unknown> = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"nested":{"__proto__":{"deepPolluted":true},"constructor":"skip","prototype":"skip","safe":"ok"}}',
    ) as Record<string, unknown>;
    circular['summary'] = 'must-not-overwrite-envelope';
    circular['first'] = sharedLeaf;
    circular['second'] = sharedLeaf;
    circular['self'] = circular;

    const sanitized = sanitizeConsoleExtra(circular, (text) => text);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(({} as Record<string, unknown>)['deepPolluted']).toBeUndefined();
    expect(Object.hasOwn(sanitized, '__proto__')).toBe(false);
    expect(Object.hasOwn(sanitized, 'constructor')).toBe(false);
    expect(Object.hasOwn(sanitized, 'prototype')).toBe(false);
    expect(Object.hasOwn(sanitized, 'summary')).toBe(false);
    expect(sanitized['nested']).toEqual({ safe: 'ok' });
    expect(sanitized['first']).toEqual({ note: 'keep-me' });
    expect(sanitized['second']).toEqual({ note: 'keep-me' });
    expect(sanitized['self']).toBe('[Circular]');
    expect(() => JSON.stringify(sanitized)).not.toThrow();
  });

  it('enforces the 20-finding cap atomically at run scope across phases, turns, and transient retries', async () => {
    const { store, clock, activityIngest } = createTestStore();
    const { factory, handles } = createFakeClientFactory();
    const supervisor = createLocalSessionSupervisor({
      store,
      activityIngest,
      createClient: factory,
      platform: 'linux',
      maxTransientRetries: 1,
      retryBackoffMs: [1],
      now: () => (clock.now += 10),
    });

    // 1. Planner turn records 12 findings
    const tPlan = seedTurn(store, 996, {
      passKind: 'planner_initial',
      role: 'planner',
    });
    supervisor.enqueue(tPlan);
    await waitFor(() => handles.length === 1 && handles[0]!.sendPrompt !== null);
    const planFindingTool = handles[0]!.sessionConfig.tools!.find((t) => t.name === 'report_finding')!;
    for (let i = 1; i <= 12; i += 1) {
      const res = await planFindingTool.handler({
        path: `src/f-${i}.ts`,
        summary: `Planner finding ${i}`,
        suggestion: 'Fix later',
      });
      expect(JSON.parse(res.textResultForLlm)).toEqual({ recorded: true, count: i, remaining: 20 - i });
    }
    handles[0]!.finish();
    await waitFor(() => !supervisor.isLive(tPlan.sessionRowId));
    expect(store.countRunFindings(tPlan.runId)).toBe(12);

    // 2. Implementer turn on the SAME run records 5 findings, hits a transient retry, then records 3 more -> 20 total;
    //    the 21st finding is capped atomically at run scope!
    store.createPieces(tPlan.runId, planOf({
      summary: 'Test plan',
      pieces: [{ id: 'p1', title: 'P1', scope: 'scope', acceptanceChecks: ['ok'], dependsOn: [] }],
    }));
    const implSession = store.addSession({
      runId: tPlan.runId,
      pieceId: 'p1',
      role: 'implementer',
      workMode: 'factory_managed',
      model: 'gpt-5',
      reasoningEffort: null,
      sessionId: null,
      headSha: 'a'.repeat(40),
      pendingTurnId: 'implement_piece',
    });
    store.addLocalTurn({
      sessionRowId: implSession.id,
      runId: tPlan.runId,
      passKind: 'implement_piece',
      baseSha: 'a'.repeat(40),
    });
    supervisor.enqueue({
      ...tPlan,
      sessionRowId: implSession.id,
      pieceId: 'p1',
      passKind: 'implement_piece',
      agent: resolvePhaseAgent('implement_piece'),
      prepareRetry: async () => {},
    });

    await waitFor(() => handles.length === 2 && handles[1]!.sendPrompt !== null);
    const implFindingTool1 = handles[1]!.sessionConfig.tools!.find((t) => t.name === 'report_finding')!;
    for (let i = 13; i <= 17; i += 1) {
      const res = await implFindingTool1.handler({
        path: `src/f-${i}.ts`,
        summary: `Impl attempt 1 finding ${i}`,
        suggestion: 'Fix later',
      });
      expect(JSON.parse(res.textResultForLlm)).toEqual({ recorded: true, count: i, remaining: 20 - i });
    }

    // Trigger transient retry so a brand-new factory-tools instance is constructed on the same turn
    handles[1]!.fail(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
    await waitFor(() => handles.length === 3 && handles[2]!.sendPrompt !== null);
    const implFindingTool2 = handles[2]!.sessionConfig.tools!.find((t) => t.name === 'report_finding')!;
    for (let i = 18; i <= 20; i += 1) {
      const res = await implFindingTool2.handler({
        path: `src/f-${i}.ts`,
        summary: `Impl retry finding ${i}`,
        suggestion: 'Fix later',
      });
      expect(JSON.parse(res.textResultForLlm)).toEqual({ recorded: true, count: i, remaining: 20 - i });
    }

    // 21st finding must be capped!
    const capped = await implFindingTool2.handler({
      path: 'src/f-21.ts',
      summary: 'Over-cap finding 21',
      suggestion: 'Should not persist',
    });
    expect(JSON.parse(capped.textResultForLlm)).toEqual({
      recorded: false,
      capped: true,
      count: 20,
      limit: 20,
    });
    expect(store.countRunFindings(tPlan.runId)).toBe(20);

    handles[2]!.finish();
    await waitFor(() => !supervisor.isLive(implSession.id));
  });

  it.each<[string, (setup: { db: SQLite.Database; fillActivity: () => void }) => void]>([
    ["the session's activity is full", ({ fillActivity }) => fillActivity()],
    ['the activity cannot be written', ({ db }) => db.exec(`
      CREATE TEMP TRIGGER fail_finding BEFORE INSERT ON run_activity_events
      WHEN json_extract(NEW.payload_json, '$.toolName') = 'report_finding'
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`)],
  ])('tells the agent that a finding was not saved when %s', async (_case, breakActivity) => {
    const { db, store, bus, clock } = createTestStore();
    const activityIngest = createActivityIngest({ store, bus, now: () => clock.now, caps: { info: 20 } });
    const { factory, handles } = createFakeClientFactory();
    const supervisor = createLocalSessionSupervisor({
      store, activityIngest, createClient: factory, platform: 'linux', now: () => (clock.now += 10),
    });
    const turn = seedTurn(store, 997);
    supervisor.enqueue(turn);
    await waitFor(() => handles.length === 1 && handles[0]!.sendPrompt !== null);
    const tool = handles[0]!.sessionConfig.tools!.find(({ name }) => name === 'report_finding')!;
    const report = async (summary: string) =>
      JSON.parse((await tool.handler({ path: 'src/a.ts', summary, suggestion: 'Fix later' })).textResultForLlm);
    const notes = () => store.activity(turn.runId, 100).filter(({ label }) => label.startsWith('Reported finding'));

    expect(await report('Saved')).toEqual({ recorded: true, count: 1, remaining: 19 });
    breakActivity({ db, fillActivity() {
      let event = 0;
      while (activityIngest.record({
        runId: turn.runId, sessionRowId: turn.sessionRowId, runtimeSource: 'factory_managed', eventId: `fill:${event++}`,
        sdkType: 'supervisor.status', category: 'lifecycle', level: 3, status: 'info', title: 'Fill', payload: {},
      }) !== null);
    } });
    for (const summary of ['Lost', 'Lost again']) {
      expect(await report(summary)).toEqual({ recorded: false, count: 1, reason: expect.stringMatching(/not saved/) });
    }
    expect(store.countRunFindings(turn.runId)).toBe(1);
    expect(notes()).toHaveLength(1);

    handles[0]!.finish();
    await waitFor(() => !supervisor.isLive(turn.sessionRowId));
  });
});
