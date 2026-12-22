import Fastify, { type FastifyInstance, type InjectOptions } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  RunAcceptedDto,
  RunActivityDto,
  RunActivityEventDto,
  RunDefaultsDto,
  RunDetailDto,
  RunOptionsDto,
  RunPullDto,
  RunPullFileDto,
  RunsDto,
  RunsOverviewDto,
  TakeoverPreviewDto,
} from '../../../shared/slices/runs/schemas.js';
import { createSessionGuards } from '../../core/http/guards.js';
import { ApiFailure, sendProblem } from '../../core/http/problems.js';
import { createSseSessionRegistry, type SseSessionRegistry } from '../../core/http/sse-registry.js';
import { createActivityEventBus } from './activity/bus.js';
import type { RunActivityStreamHandle } from './activity-stream-route.js';
import { registerRunRoutes, type RunRoutesPort } from './routes.js';

const origin = 'https://factory.example';
const cookie = 'factory_session=session-one';
const otherCookie = 'factory_session=session-two';
const authHeaders = { cookie };
const writeHeaders = { cookie, origin, 'x-csrf-token': 'test-token' };
const requester = { id: 'user-one' };
const otherRequester = { id: 'user-two' };

const closedAvailability = { available: false as const, reasonCode: 'RUNS_DISABLED' };
const openAvailability = { available: true as const };

const noRunDefaults: RunDefaultsDto = {
  workMode: null,
  plannerModel: null,
  implementerModel: null,
  reviewerModel: null,
  mergerModel: null,
};

const sampleRunRow: RunsDto['items'][number] = {
  runId: 'run:1',
  workItemKey: '42',
  title: 'Sample run',
  issueUrl: 'https://github.com/octo/repo/issues/42',
  state: 'planning',
  workMode: 'factory_managed',
  pieceCounts: {},
  liveSessions: 0,
  usage: { measured: null, unmeasuredSessions: 0 },
  updatedAt: '2026-12-16T10:00:00.000Z',
};

const sampleDetail: RunDetailDto = {
  run: sampleRunRow,
  pull: null,
  planner: { model: 'gpt-5', reasoningEffort: null },
  implementer: { model: 'gpt-5', reasoningEffort: null },
  reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
  merger: { model: 'gpt-5', reasoningEffort: null },
  conflictStage: null,
  attention: null,
  plan: null,
  previousPlan: null,
  revisionsLeft: 3,
  pieces: [],
  sessions: [],
  activity: [],
  observedAt: null,
  actions: {
    approve: closedAvailability,
    requestChanges: closedAvailability,
    reject: closedAvailability,
    retryPlanning: closedAvailability,
    recheck: closedAvailability,
    stop: openAvailability,
  },
};

const sampleOptions: RunOptionsDto = {
  copilotAccountId: null,
  start: closedAvailability,
  workModes: { github_managed: closedAvailability, factory_managed: closedAvailability },
  models: { availability: closedAvailability, items: [] },
  defaults: null,
  limits: {
    maxPieces: 6,
    maxParallel: 3,
    maxPlanRevisions: 3,
    maxReviewRounds: 2,
    maxConflictAttempts: 3,
    conflictStageMs: 1_800_000,
  },
};

const sampleOverview: RunsOverviewDto = {
  days: 7,
  range: '7d',
  repositories: [],
  unchecked: [],
  runs: [],
  summary: {
    runsInFlight: 0,
    activeSessions: 0,
    needsYouRuns: 0,
    needsYouHasDecision: false,
    oldestWaitAt: null,
    prsOpened: 0,
    prsMerged: 0,
    prsClosedUnmerged: 0,
    credits: { measured: null, unmeasuredSessions: 0, premiumRequests: null },
    medianCreditsPerMergedPr: { value: null, sampleSize: 0 },
    dailyCredits: [],
    dailyRunsInFlight: [],
    models: [],
    friction: {
      usedAllReviewRounds: 0,
      failedChecks: 0,
      agentQuestions: 0,
      planRevisionsRequested: 0,
      strayChanges: 0,
      retries: 0,
    },
  },
};

const sampleEvent: RunActivityEventDto = {
  seq: 1,
  eventId: 'tool:tc-1',
  parentEventId: null,
  pieceId: 'piece-1',
  sessionRowId: 'sess-1',
  runtimeSource: 'factory_managed',
  sdkType: 'tool.execution_complete',
  category: 'tool',
  level: 'info',
  status: 'succeeded',
  title: 'Started',
  occurredAt: '2026-12-16T10:00:00.000Z',
  payload: { summary: 'Started' },
};

function makePort(overrides: Partial<RunRoutesPort> = {}): RunRoutesPort {
  return {
    options: vi.fn(() => sampleOptions),
    start: vi.fn((): RunAcceptedDto => ({ runId: 'run:1', state: 'planning' })),
    list: vi.fn((): RunsDto => ({ items: [sampleRunRow], nextCursor: null })),
    detail: vi.fn((): RunDetailDto => sampleDetail),
    decide: vi.fn(() => ({ operationId: 'decision-1' })),
    act: vi.fn(() => ({ operationId: 'action-1' })),
    stop: vi.fn(() => ({ operationId: 'stop-1' })),
    defaults: vi.fn((): RunDefaultsDto => noRunDefaults),
    saveDefaults: vi.fn((_req, saved: RunDefaultsDto) => saved),
    ...overrides,
  };
}

describe('registerRunRoutes', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()!.close();
    }
  });

  async function buildTestApp(
    runs?: RunRoutesPort | (() => RunRoutesPort | undefined),
    sseRegistry: SseSessionRegistry = createSseSessionRegistry(),
  ): Promise<FastifyInstance> {
    const app = Fastify({
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
    });
    apps.push(app);
    app.setErrorHandler(sendProblem);
    app.addHook('preClose', async () => {
      sseRegistry.closeAll();
    });
    const guards = createSessionGuards({
      origin,
      resolveRequester: (sid) => {
        if (sid === 'session-one') return requester;
        if (sid === 'session-two') return otherRequester;
        return null;
      },
      verifyCsrf: (sid, token) =>
        (sid === 'session-one' || sid === 'session-two') && token === 'test-token',
    });
    registerRunRoutes(app, { runs, guards, sseRegistry });
    await app.ready();
    return app;
  }

  it('serves only the authenticated global pulse and leaves the run named pulse addressable', async () => {
    const snapshot = { repositories: [], uncheckedIds: ['other'], uncheckedCount: 1, runs: [], summary: {
      runsInFlight: 0, needsYouRuns: 0, needsYouHasDecision: false, credits: { measured: null, unmeasuredSessions: 0 },
    } };
    const pulse = vi.fn(() => snapshot);
    const app = await buildTestApp(makePort({ pulse }));
    const url = '/api/run-pulse';
    expect((await app.inject(url)).statusCode).toBe(401);
    expect((await app.inject({ url: `${url}?repoId=r1`, headers: authHeaders })).statusCode).toBe(400);
    expect(pulse).not.toHaveBeenCalled();
    const response = await app.inject({ url, headers: authHeaders });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual(snapshot);
    expect(pulse).toHaveBeenCalledWith(requester);
    pulse.mockReturnValueOnce({ ...snapshot, uncheckedCount: -1 });
    expect((await app.inject({ url, headers: authHeaders })).statusCode).toBe(500);
    const detail = await app.inject({ url: '/api/runs/pulse', headers: authHeaders });
    expect(detail.json()).toEqual(sampleDetail);
  });

  it.each([
    { workMode: 'factory_managed', runnerId: '11111111-2222-4333-8444-555555555555' },
    { workMode: 'unsupported' },
  ])('refuses stale launch fields without starting a run: %o', async (selection) => {
    const port = makePort();
    const app = await buildTestApp(port);
    const response = await app.inject({
      method: 'POST', url: '/api/connections/c/runs', headers: writeHeaders,
      payload: { startRequestId: 'start', workItemKey: '42', copilotAccountId: 'cop-1', ...selection },
    });
    expect(response.statusCode).toBe(400);
    expect(port.start).not.toHaveBeenCalled();
  });

  it('returns 409 CAPABILITY_UNAVAILABLE when runs port or optional capabilities are absent', async () => {
    const unconfigured = await buildTestApp(undefined);
    const bare = await buildTestApp(makePort());

    const baseChecks: InjectOptions[] = [
      { method: 'GET', url: '/api/connections/c/run-options' },
      { method: 'GET', url: '/api/connections/c/runs?state=active' },
      { method: 'GET', url: '/api/runs' },
      { method: 'GET', url: '/api/runs/run%3A1' },
      { method: 'GET', url: '/api/copilot/run-defaults' },
      {
        method: 'POST',
        url: '/api/connections/c/runs',
        payload: {
          startRequestId: 's-1',
          workItemKey: '42',
          copilotAccountId: 'cop-1',
          workMode: 'github_managed',
        },
      },
      {
        method: 'POST',
        url: '/api/runs/run%3A1/plan-decisions',
        payload: { requestId: 'd-1', revision: 1, decision: 'approve' },
      },
      {
        method: 'POST',
        url: '/api/runs/run%3A1/actions',
        payload: { requestId: 'a-1', action: 'recheck' },
      },
      { method: 'POST', url: '/api/runs/run%3A1/stop', payload: { confirmed: true } },
      { method: 'PUT', url: '/api/copilot/run-defaults', payload: noRunDefaults },
    ];

    for (const req of baseChecks) {
      const res = await unconfigured.inject({ ...req, headers: writeHeaders });
      expect(res.statusCode, String(req.url)).toBe(409);
      expect(res.json()).toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    }

    const optionalChecks: InjectOptions[] = [
      { method: 'GET', url: '/api/run-pulse' },
      { method: 'GET', url: '/api/runs' },
      { method: 'GET', url: '/api/runs/run-1/activity' },
      { method: 'GET', url: '/api/runs/run-1/activity/stream' },
      { method: 'GET', url: '/api/runs/run-1/pull' },
      {
        method: 'GET',
        url: `/api/runs/run-1/pull/file?headSha=${'a'.repeat(40)}&baseSnapshot=${'b'.repeat(64)}&fileId=${'c'.repeat(64)}&fileProof=${'d'.repeat(64)}`,
      },
      { method: 'GET', url: '/api/runs/run-1/takeover-preview' },
      { method: 'POST', url: '/api/runs/run-1/refresh' },
      {
        method: 'POST',
        url: '/api/runs/run-1/takeover',
        payload: { requestId: 't-1', expectedEpoch: 1, copilotAccountId: 'acc-1' },
      },
      {
        method: 'POST',
        url: '/api/runs/run-1/merge',
        payload: { requestId: 'm-1', method: 'squash', expectedHeadSha: 'abc123' },
      },
    ];

    for (const req of optionalChecks) {
      const res = await bare.inject({ ...req, headers: writeHeaders });
      expect(res.statusCode, String(req.url)).toBe(409);
      expect(res.json()).toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    }
  });

  it('serves reads, 202 Location receipts, takeover, defaults, and merge head-binding (409 PULL_HEAD_CHANGED)', async () => {
    const merge = vi.fn(
      (_req, _id: string, input: { expectedHeadSha: string }): { statusCode: 200 | 202; detail: RunDetailDto } => {
        if (input.expectedHeadSha === 'stale-sha') {
          throw new ApiFailure('PULL_HEAD_CHANGED');
        }
        if (input.expectedHeadSha === 'uncertain-sha') {
          return { statusCode: 202, detail: sampleDetail };
        }
        return { statusCode: 200, detail: sampleDetail };
      },
    );
    const pull = vi.fn((): RunPullDto => ({ pull: null }));
    const pullFile = vi.fn(
      (): RunPullFileDto => ({
        headSha: 'a'.repeat(40),
        fileId: 'c'.repeat(64),
        source: { state: 'text', text: 'hello' },
        diff: { state: 'binary' },
      }),
    );
    const takeoverPreview = vi.fn(
      (): TakeoverPreviewDto => ({
        runId: 'run-1',
        state: 'working',
        workMode: 'github_managed',
        ownerDeviceName: 'Laptop',
        epoch: 2,
        snapshotBlobSha: 'a'.repeat(40),
        lastSnapshotAt: '2026-12-16T10:00:00.000Z',
        liveDeviceWarning: false,
        provenanceVerified: true,
        provenanceReason: null,
        models: { planner: 'gpt-5', implementer: 'gpt-5', reviewer: 'claude-sonnet-4', merger: 'gpt-5' },
        customInstructions: null,
        pendingFeedback: null,
        pieceRetryGuidance: [],
        conflictGuidance: null,
      }),
    );
    const takeover = vi.fn((): RunDetailDto => sampleDetail);
    const refresh = vi.fn((): RunDetailDto => sampleDetail);
    const activity = vi.fn(
      (): RunActivityDto => ({
        runId: 'run-1',
        workMode: 'factory_managed',
        live: false,
        finalized: true,
        mirrored: false,
        sessions: [],
        levelCounts: { error: 0, warn: 0, info: 1, debug: 0, trace: 0 },
        events: [sampleEvent],
        firstSeq: 1,
        nextSeq: 1,
        hasEarlier: false,
        hasMore: false,
      }),
    );
    const overview = vi.fn((): RunsOverviewDto => sampleOverview);

    const port = makePort({
      overview,
      activity,
      pull,
      pullFile,
      refresh,
      takeoverPreview,
      takeover,
      merge,
    });
    const app = await buildTestApp(port);

    // Unauthenticated & missing CSRF rejections
    expect((await app.inject('/api/runs/run%3A1')).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/runs/run%3A1/merge',
          headers: authHeaders,
          payload: { requestId: 'm-1', method: 'squash', expectedHeadSha: 'head-1' },
        })
      ).statusCode,
    ).toBe(403);

    // Reads
    expect((await app.inject({ url: '/api/connections/c/run-options', headers: authHeaders })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/connections/c/run-options?refresh=1', headers: authHeaders })).json()).toEqual(sampleOptions);
    expect((await app.inject({ url: '/api/connections/c/run-options?refresh=invalid', headers: authHeaders })).statusCode).toBe(400);
    expect((await app.inject({ url: '/api/connections/c/runs?state=active', headers: authHeaders })).statusCode).toBe(
      200,
    );
    expect((await app.inject({ url: '/api/runs?range=7d', headers: authHeaders })).json()).toEqual(sampleOverview);
    expect((await app.inject({ url: '/api/runs/run%3A1', headers: authHeaders })).json()).toEqual(sampleDetail);
    expect((await app.inject({ url: '/api/runs/run-1/activity', headers: authHeaders })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/runs/run-1/pull', headers: authHeaders })).json()).toEqual({ pull: null });
    expect(
      (
        await app.inject({
          url: `/api/runs/run-1/pull/file?headSha=${'a'.repeat(40)}&baseSnapshot=${'b'.repeat(64)}&fileId=${'c'.repeat(64)}&fileProof=${'d'.repeat(64)}`,
          headers: authHeaders,
        })
      ).statusCode,
    ).toBe(200);
    expect((await app.inject({ url: '/api/runs/run-1/takeover-preview', headers: authHeaders })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/copilot/run-defaults', headers: authHeaders })).json()).toEqual(
      noRunDefaults,
    );

    // 202 Accepted + Location commands
    const started = await app.inject({
      method: 'POST',
      url: '/api/connections/c/runs',
      headers: writeHeaders,
      payload: {
        startRequestId: 's-1',
        expectedConnectionGeneration: 2,
        workItemKey: '42',
        copilotAccountId: 'cop-1',
        workMode: 'github_managed',
      },
    });
    expect(started.statusCode).toBe(202);
    expect(started.headers.location).toBe('/api/runs/run%3A1');

    for (const [url, payload, opId] of [
      ['/api/runs/run%3A1/plan-decisions', { requestId: 'd-1', revision: 1, decision: 'approve' }, 'decision-1'],
      ['/api/runs/run%3A1/actions', { requestId: 'a-1', action: 'recheck' }, 'action-1'],
      ['/api/runs/run%3A1/stop', { confirmed: true }, 'stop-1'],
    ] as const) {
      const res = await app.inject({ method: 'POST', url, headers: writeHeaders, payload });
      expect(res.statusCode).toBe(202);
      expect(res.headers.location).toBe('/api/runs/run%3A1');
      expect(res.json()).toEqual({ operationId: opId });
    }

    // Refresh, takeover, question answer, save defaults
    expect((await app.inject({ method: 'POST', url: '/api/runs/run-1/refresh', headers: writeHeaders })).statusCode).toBe(
      200,
    );
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/runs/run-1/takeover',
          headers: writeHeaders,
          payload: { requestId: 't-1', expectedEpoch: 2, copilotAccountId: 'acc-1', intent: 'stop' },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/copilot/run-defaults',
          headers: writeHeaders,
          payload: noRunDefaults,
        })
      ).statusCode,
    ).toBe(200);

    // Merge head-binding: 200 merged, 202 uncertain, 409 PULL_HEAD_CHANGED
    const mergedOk = await app.inject({
      method: 'POST',
      url: '/api/runs/run-1/merge',
      headers: writeHeaders,
      payload: { requestId: 'm-1', method: 'squash', expectedHeadSha: 'good-sha' },
    });
    expect(mergedOk.statusCode).toBe(200);
    expect(mergedOk.headers['cache-control']).toBe('no-store');

    const mergedUncertain = await app.inject({
      method: 'POST',
      url: '/api/runs/run-1/merge',
      headers: writeHeaders,
      payload: { requestId: 'm-2', method: 'rebase', expectedHeadSha: 'uncertain-sha' },
    });
    expect(mergedUncertain.statusCode).toBe(202);

    const mergedStale = await app.inject({
      method: 'POST',
      url: '/api/runs/run-1/merge',
      headers: writeHeaders,
      payload: { requestId: 'm-3', method: 'merge', expectedHeadSha: 'stale-sha' },
    });
    expect(mergedStale.statusCode).toBe(409);
    expect(mergedStale.json()).toMatchObject({ status: 409, code: 'PULL_HEAD_CHANGED' });
  });

  it('registers SSE activity stream in SseSessionRegistry, supports Last-Event-ID & multi-page backpressure replay, and closes immediately on sseRegistry.closeForSession(sid)', async () => {
    const sseRegistry = createSseSessionRegistry();
    const bus = createActivityEventBus();
    const largeChunk = 'x'.repeat(32 * 1024);

    let sessionOneDisposed = false;
    let sessionTwoDisposed = false;

    let authorized = true;
    const activityStream = vi.fn(
      (
        principal: { id: string },
        runId: string,
        query: { afterSeq?: string },
      ): RunActivityStreamHandle => {
        const afterSeq = Number(query.afterSeq ?? 0);
        if (runId === 'run-nonlive') {
          return {
            initial: [
              sampleEvent,
              { ...sampleEvent, seq: 2, level: 'debug' },
              { ...sampleEvent, seq: 3, category: 'lifecycle' },
              { ...sampleEvent, seq: 4, pieceId: 'other-piece' },
              { ...sampleEvent, seq: 5, sessionRowId: 'other-sess' },
            ],
            live: false,
            finalized: false,
            terminalState: null,
            subscribe: () => () => {},
            trackStream: () => () => {},
          };
        }
        if (runId === 'run-bp') {
          return {
            initial: [sampleEvent].filter((e) => e.seq > afterSeq),
            *replayMore() {
              yield Array.from({ length: 25 }, (_, idx) => ({
                ...sampleEvent,
                seq: idx + 2,
                eventId: `tool:bp-${idx + 2}`,
                payload: { summary: largeChunk },
              }));
            },
            countsSnapshot: () => ({
              seq: 26,
              levelCounts: { error: 0, warn: 0, info: 26, debug: 1, trace: 0 },
            }),
            live: false,
            finalized: true,
            terminalState: 'completed',
            subscribe: () => () => {},
            trackStream: () => () => {},
          };
        }
        return {
          initial: [sampleEvent].filter((e) => e.seq > afterSeq),
          countsSnapshot: () => ({
            seq: 1,
            levelCounts: { error: 0, warn: 0, info: 1, debug: 0, trace: 0 },
          }),
          live: true,
          finalized: false,
          terminalState: null,
          isAuthorized: () => authorized,
          subscribe: (listener) => bus.subscribe(runId, listener),
          trackStream: (close) => bus.trackStream(close),
          dispose: () => {
            if (principal.id === requester.id) sessionOneDisposed = true;
            if (principal.id === otherRequester.id) sessionTwoDisposed = true;
          },
        };
      },
    );

    const app = await buildTestApp(makePort({ activityStream }), sseRegistry);
    const address = await app.listen({ host: '127.0.0.1', port: 0 });

    // 1. Multi-page replay under backpressure + Last-Event-ID resume
    const bpRes = await fetch(`${address}/api/runs/run-bp/activity/stream`, {
      headers: { cookie, 'Last-Event-ID': '1' },
    });
    expect(bpRes.status).toBe(200);
    const bpText = await bpRes.text();
    expect(bpText).not.toContain('id: 1\n');
    expect(bpText).toContain('id: 26\n');
    expect(bpText).toContain('event: counts\n');
    expect(bpText).toContain('event: done\ndata: {"runId":"run-bp","state":"completed","finalized":true}');

    // 2. Review Focus #1: open two live streams for session-one and session-two; closeForSession('session-one') terminates ONLY session-one
    const resOne = await fetch(`${address}/api/runs/run-live/activity/stream`, { headers: { cookie } });
    const resTwo = await fetch(`${address}/api/runs/run-live/activity/stream`, { headers: { cookie: otherCookie } });
    expect(resOne.status).toBe(200);
    expect(resTwo.status).toBe(200);

    const readerOne = resOne.body!.getReader();
    const readerTwo = resTwo.body!.getReader();
    const decoder = new TextDecoder();

    // Drain initial replay frame on both streams
    let textOne = '';
    while (!textOne.includes('event: counts')) {
      const chunk = await readerOne.read();
      if (chunk.done) break;
      textOne += decoder.decode(chunk.value, { stream: true });
    }
    let textTwo = '';
    while (!textTwo.includes('event: counts')) {
      const chunk = await readerTwo.read();
      if (chunk.done) break;
      textTwo += decoder.decode(chunk.value, { stream: true });
    }

    // Logout session-one via SseSessionRegistry
    sseRegistry.closeForSession('session-one');
    await vi.waitFor(() => expect(sessionOneDisposed).toBe(true));
    expect(sessionTwoDisposed).toBe(false);

    // Stream one must close immediately (done: true)
    const remainingOne = await readerOne.read();
    expect(remainingOne.done).toBe(true);

    // Stream two remains live and receives filtered count updates + matching events
    bus.publish({
      seq: 2,
      runId: 'run-live',
      pieceId: 'piece-1',
      sessionRowId: 'sess-1',
      runtimeSource: 'factory_managed',
      eventId: 'tool:tc-debug',
      sourceVersion: null,
      parentEventId: null,
      sdkType: 'tool.execution_start',
      category: 'tool',
      level: 4,
      status: 'running',
      title: 'Debug-only event',
      payload: {},
      occurredAt: 1_500,
    });
    bus.publish({
      seq: 3,
      runId: 'run-live',
      pieceId: 'piece-1',
      sessionRowId: 'sess-1',
      runtimeSource: 'factory_managed',
      eventId: 'tool:tc-2',
      sourceVersion: null,
      parentEventId: null,
      sdkType: 'tool.execution_complete',
      category: 'tool',
      level: 3,
      status: 'succeeded',
      title: 'Still live on session two',
      payload: {},
      occurredAt: 2_000,
    });
    bus.notifyFinalized('run-live', 'completed');
    while (!textTwo.includes('event: done')) {
      const chunk = await readerTwo.read();
      if (chunk.done) break;
      textTwo += decoder.decode(chunk.value, { stream: true });
    }
    expect(textTwo).toContain('event: count\ndata: {"seq":2,"level":"debug"}');
    expect(textTwo).toContain('Still live on session two');

    // 3. Non-finalized non-live stream with category/pieceId/sessionId filters closes cleanly without done frame
    const nonLiveRes = await fetch(
      `${address}/api/runs/run-nonlive/activity/stream?categories=tool&pieceId=piece-1&sessionId=sess-1&minLevel=info`,
      { headers: { cookie, 'Last-Event-ID': 'bad-id' } },
    );
    const nonLiveText = await nonLiveRes.text();
    expect(nonLiveText).toContain('id: 1\n');
    expect(nonLiveText).not.toContain('id: 2\n');
    expect(nonLiveText).not.toContain('id: 3\n');
    expect(nonLiveText).not.toContain('id: 4\n');
    expect(nonLiveText).not.toContain('id: 5\n');
    expect(nonLiveText).not.toContain('event: done');

    // 4. Live stream closes when isAuthorized() becomes false
    const revRes = await fetch(
      `${address}/api/runs/run-revoked/activity/stream?categories=tool&pieceId=piece-1&sessionId=sess-1`,
      { headers: { cookie } },
    );
    const revReader = revRes.body!.getReader();
    let revText = '';
    while (!revText.includes('event: counts')) {
      const chunk = await revReader.read();
      if (chunk.done) break;
      revText += decoder.decode(chunk.value, { stream: true });
    }
    authorized = false;
    bus.publish({
      seq: 2,
      runId: 'run-revoked',
      pieceId: 'piece-1',
      sessionRowId: 'sess-1',
      runtimeSource: 'factory_managed',
      eventId: 'tool:rev',
      sourceVersion: null,
      parentEventId: null,
      sdkType: 'tool.execution_complete',
      category: 'tool',
      level: 3,
      status: 'succeeded',
      title: 'Should not arrive after revocation',
      payload: {},
      occurredAt: 3_000,
    });
    const revEnd = await revReader.read();
    expect(revEnd.done).toBe(true);
  });
});
