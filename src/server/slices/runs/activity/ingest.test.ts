import { context, logs, metrics, propagation, trace } from '@opentelemetry/api';
import { AggregationTemporality, InMemoryMetricExporter, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import type SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { createRunStore, type NewRun } from '../store/store.js';
import { domainOperation } from '../../../core/telemetry/domain.js';
import { startBackendTelemetry } from '../../../core/telemetry/sdk.js';
import { createActivityEventBus, type ActivityStreamMessage } from './bus.js';
import { DEFAULT_ACTIVITY_TIER_CAPS } from './constants.js';
import { createActivityIngest } from './ingest.js';
import type { ActivityEventInput, ActivityLevel } from './types.js';

const databases: SQLite.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) {
    if (db.open) db.close();
  }
});

function makeNewRun(issue = 42): NewRun {
  return {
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
    title: 'Unified activity ingest test run',
    issueUrl: `https://github.com/org/repo/issues/${issue}`,
    workMode: 'factory_managed',
    planner: { model: 'claude-opus-4', reasoningEffort: 'medium' },
    implementer: { model: 'gpt-5', reasoningEffort: 'high' },
    reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
    merger: { model: 'claude-sonnet-4', reasoningEffort: null },
  };
}

function createFixture() {
  const db = openMigratedTestDb();
  databases.push(db);
  db.exec(`
    INSERT INTO users VALUES ('alice');
    INSERT INTO identities (id, user_id, provider, issuer, subject)
      VALUES ('identity', 'alice', 'github', 'github.com', '14');
    INSERT INTO repositories (id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url)
      VALUES ('repo', 'github', 'github.com', '5', '7', 'https://github.com/org/repo');
    INSERT INTO repo_connections (id, repo_id, user_id, identity_id, connected_at)
      VALUES ('conn', 'repo', 'alice', 'identity', 1);
  `);
  const clock = { now: 10_000 };
  const store = createRunStore(db, () => clock.now);
  const bus = createActivityEventBus();
  const runId = store.createRun(makeNewRun());
  return { db, clock, store, bus, runId };
}

function makeEventInput(
  runId: string,
  overrides: Partial<ActivityEventInput> = {},
): ActivityEventInput {
  return {
    runId,
    pieceId: 'p1',
    sessionRowId: 'sess-1',
    runtimeSource: 'factory_managed',
    eventId: 'sdk:evt-1',
    sdkType: 'tool.execution_start',
    category: 'tool',
    level: 3,
    status: 'running',
    title: 'Tool view started',
    payload: { toolName: 'view' },
    ...overrides,
  };
}

describe('createActivityIngest', () => {
  it('persists to RunStore before publishing to ActivityEventBus and suppresses duplicate sourceVersion', () => {
    const { store, bus, runId, clock } = createFixture();
    const ingest = createActivityIngest({ store, bus, now: () => clock.now });

    const observedInStoreDuringPublish: number[] = [];
    const received: ActivityStreamMessage[] = [];

    bus.subscribe(runId, (msg) => {
      received.push(msg);
      if (msg.type === 'event') {
        const persisted = store.activityEvents(runId, { minLevel: 'trace' });
        observedInStoreDuringPublish.push(persisted.length);
      }
    });

    const first = ingest.record(
      makeEventInput(runId, {
        eventId: 'github:task-1',
        parentEventId: 'subagent:parent-1',
        sourceVersion: 'github:task-1:v1',
        runtimeSource: 'github_managed',
        sdkType: 'github.task_state',
        category: 'lifecycle',
        level: 3,
        status: 'running',
        title: 'Task running',
      }),
    );
    expect(first).not.toBeNull();
    expect(first!.occurredAt).toBe(10_000);
    expect(first!.parentEventId).toBe('subagent:parent-1');
    expect(observedInStoreDuringPublish).toEqual([1]);
    expect(received).toEqual([{ type: 'event', event: first }]);

    // Duplicate sourceVersion returns null and does not publish to the bus.
    const dup = ingest.record(
      makeEventInput(runId, {
        eventId: 'github:task-1',
        sourceVersion: 'github:task-1:v1',
        runtimeSource: 'github_managed',
        sdkType: 'github.task_state',
        category: 'lifecycle',
        level: 3,
        status: 'running',
        title: 'Task running (duplicate)',
      }),
    );
    expect(dup).toBeNull();
    expect(received).toHaveLength(1);
    expect(store.activityEvents(runId, { minLevel: 'trace' })).toHaveLength(1);
  });

  it('does not publish to the bus when store persistence throws', () => {
    const { store, bus, runId } = createFixture();
    const publishSpy = vi.spyOn(bus, 'publish');
    const ingest = createActivityIngest({ store, bus });

    expect(() =>
      ingest.record(
        makeEventInput('missing-run-id', {
          eventId: 'sdk:fail',
        }),
      ),
    ).toThrow();
    expect(publishSpy).not.toHaveBeenCalled();
    expect(store.activityEvents(runId, { minLevel: 'trace' })).toHaveLength(0);
  });

  it('redacts secrets in title/payload, strips disallowed keys, and bounds oversized payloads', () => {
    const { store, bus, runId } = createFixture();
    const ingest = createActivityIngest({ store, bus });

    const saved = ingest.record(
      makeEventInput(runId, {
        title: 'Fetched https://api.example.com?token=secret_query_token_12345',
        payload: {
          detail: `ghp_1234567890abcdefghijklmnop ${'x'.repeat(20_000)}`,
          encryptedContent: 'must-be-stripped',
          reasoningOpaque: 'also-stripped',
        },
      }),
    );

    expect(saved).not.toBeNull();
    expect(saved!.title).not.toContain('secret_query_token_12345');
    expect(saved!.title).toContain('[REDACTED]');
    expect(saved!.payload['encryptedContent']).toBeUndefined();
    expect(saved!.payload['reasoningOpaque']).toBeUndefined();
    expect(saved!.payload['truncated']).toBe(true);
    expect(JSON.stringify(saved!.payload)).not.toContain('ghp_1234567890');
    expect(JSON.stringify(saved!.payload).length).toBeLessThanOrEqual(16_000);
  });

  it('caps 1,200 trace events at 1,000 with one warn supervisor.events_capped event while preserving error/warn/info/debug', () => {
    const { store, bus, runId, clock } = createFixture();
    expect(DEFAULT_ACTIVITY_TIER_CAPS).toEqual({ info: 2_000, debug: 2_000, trace: 1_000 });

    const ingest = createActivityIngest({
      store,
      bus,
      now: () => clock.now++,
      caps: { trace: 1_000 },
    });

    const published: ActivityStreamMessage[] = [];
    bus.subscribe(runId, (msg) => published.push(msg));

    let acceptedTrace = 0;
    let droppedTrace = 0;
    for (let i = 1; i <= 1_200; i++) {
      const record = ingest.record(
        makeEventInput(runId, {
          sessionRowId: 'sess-1',
          eventId: `sdk:trace-${i}`,
          sdkType: 'tool.shell_output',
          category: 'tool',
          level: 5,
          status: 'running',
          title: `Shell chunk ${i}`,
          payload: { chunk: i },
        }),
      );
      if (record !== null) acceptedTrace++;
      else droppedTrace++;
    }

    expect(acceptedTrace).toBe(1_000);
    expect(droppedTrace).toBe(200);

    // Subsequent error (1), warn (2), info (3), and debug (4) events for the SAME sessionRowId must still persist.
    const subsequentLevels: Array<{ level: ActivityLevel; sdkType: string; category: ActivityEventInput['category'] }> = [
      { level: 1, sdkType: 'session.error', category: 'error' },
      { level: 2, sdkType: 'session.warning', category: 'context' },
      { level: 3, sdkType: 'assistant.message', category: 'message' },
      { level: 4, sdkType: 'assistant.usage', category: 'usage' },
    ];
    for (const entry of subsequentLevels) {
      const saved = ingest.record(
        makeEventInput(runId, {
          sessionRowId: 'sess-1',
          eventId: `sdk:after-${entry.level}`,
          sdkType: entry.sdkType,
          category: entry.category,
          level: entry.level,
          status: entry.level === 1 ? 'failed' : 'info',
          title: `After cap level ${entry.level}`,
        }),
      );
      expect(saved).not.toBeNull();
    }

    // Another sessionRowId gets its own independent trace budget.
    const otherSessionTrace = ingest.record(
      makeEventInput(runId, {
        sessionRowId: 'sess-2',
        eventId: 'sdk:sess2-trace-1',
        sdkType: 'tool.shell_output',
        category: 'tool',
        level: 5,
        status: 'running',
        title: 'Other session trace',
      }),
    );
    expect(otherSessionTrace).not.toBeNull();

    // Verify exact level counts in SQLite for sess-1.
    const sess1Counts = store.activityLevelCounts(runId, { sessionRowId: 'sess-1' });
    expect(sess1Counts).toEqual({
      error: 1,
      warn: 2, // 1 supervisor.events_capped + 1 session.warning
      info: 1,
      debug: 1,
      trace: 1_000,
    });

    // Verify exactly one supervisor.events_capped warn event exists for sess-1.
    const warnRows = store
      .activityEvents(runId, { sessionRowId: 'sess-1', minLevel: 'warn', limit: 50 })
      .filter((ev) => ev.sdkType === 'supervisor.events_capped');
    expect(warnRows).toHaveLength(1);
    expect(warnRows[0]).toMatchObject({
      runId,
      pieceId: 'p1',
      sessionRowId: 'sess-1',
      runtimeSource: 'factory_managed',
      sdkType: 'supervisor.events_capped',
      category: 'lifecycle',
      level: 2,
      status: 'info',
      payload: {
        tier: 'trace',
        level: 5,
        cap: 1_000,
        sessionRowId: 'sess-1',
      },
    });

    // Bus received 1,000 trace + 1 capped warn + 4 subsequent sess-1 + 1 sess-2 trace = 1,006 events.
    expect(published).toHaveLength(1_006);
  });

  it('isolates info and debug caps, ignores deduped rows in cap counts, and leaves sessionless events uncapped', () => {
    const { store, bus, runId } = createFixture();
    const ingest = createActivityIngest({
      store,
      bus,
      caps: { info: 2, debug: 1, trace: 0 },
    });

    // Duplicate sourceVersion does not consume the info cap of 2.
    expect(
      ingest.record(makeEventInput(runId, { level: 3, eventId: 'i1', sourceVersion: 'v1' })),
    ).not.toBeNull();
    expect(
      ingest.record(makeEventInput(runId, { level: 3, eventId: 'i1', sourceVersion: 'v1' })),
    ).toBeNull();
    expect(
      ingest.record(makeEventInput(runId, { level: 3, eventId: 'i2', sourceVersion: 'v2' })),
    ).not.toBeNull();
    // 3rd distinct info event triggers the info cap.
    expect(
      ingest.record(makeEventInput(runId, { level: 3, eventId: 'i3', sourceVersion: 'v3' })),
    ).toBeNull();

    // Debug tier still has its own budget of 1.
    expect(
      ingest.record(makeEventInput(runId, { level: 4, eventId: 'd1' })),
    ).not.toBeNull();
    expect(
      ingest.record(makeEventInput(runId, { level: 4, eventId: 'd2' })),
    ).toBeNull();

    // Trace cap of 0 drops on first event and emits one capped warning (also with pieceId: null).
    expect(
      ingest.record(makeEventInput(runId, { pieceId: null, level: 5, eventId: 't1' })),
    ).toBeNull();

    const cappedRows = store
      .activityEvents(runId, { sessionRowId: 'sess-1', minLevel: 'warn', limit: 20 })
      .filter((ev) => ev.sdkType === 'supervisor.events_capped');
    expect(cappedRows.map((row) => row.payload['tier'])).toEqual(['info', 'debug', 'trace']);
    expect(cappedRows[2]!.pieceId).toBeNull();

    // Run-level events without sessionRowId are never subject to per-session caps.
    const batch = ingest.recordMany([
      makeEventInput(runId, { pieceId: null, sessionRowId: null, level: 3, eventId: 'eng-1', runtimeSource: 'engine' }),
      makeEventInput(runId, { sessionRowId: null, level: 3, eventId: 'eng-2', runtimeSource: 'engine' }),
      makeEventInput(runId, { sessionRowId: null, level: 3, eventId: 'eng-3', runtimeSource: 'engine' }),
      makeEventInput(runId, { sessionRowId: 'sess-1', level: 3, eventId: 'i4' }), // dropped by sess-1 info cap
    ]);
    expect(batch.map((ev) => ev.eventId)).toEqual(['eng-1', 'eng-2', 'eng-3']);
  });

  it('marks activity_finalized_at before notifying bus subscribers and cleans up run cap state', () => {
    const { store, bus, runId, clock } = createFixture();
    const ingest = createActivityIngest({
      store,
      bus,
      now: () => clock.now,
      caps: { trace: 1 },
      maxTrackedSessions: 3,
    });

    const runId2 = store.createRun(makeNewRun(43));
    ingest.record(makeEventInput(runId2, { sessionRowId: 'sess-run2', level: 5, eventId: 't2' }));
    ingest.record(makeEventInput(runId, { sessionRowId: 'sess-1', level: 5, eventId: 't1' }));
    ingest.record(makeEventInput(runId, { sessionRowId: 'sess-2', level: 5, eventId: 't1b' }));

    let finalizedAtDuringNotify: number | null = null;
    const messages: ActivityStreamMessage[] = [];
    bus.subscribe(runId, (msg) => {
      messages.push(msg);
      if (msg.type === 'done') {
        finalizedAtDuringNotify = store.run(runId)?.activityFinalizedAt ?? null;
      }
    });

    clock.now = 55_000;
    ingest.finalize(runId, 'completed');

    expect(finalizedAtDuringNotify).toBe(55_000);
    expect(store.run(runId)?.activityFinalizedAt).toBe(55_000);
    expect(messages).toEqual([
      { type: 'done', runId, state: 'completed', finalized: true },
    ]);

    // Both adjacent sessions must have been freed without evicting runId2's older counter.
    ingest.record(makeEventInput(runId2, { sessionRowId: 'other-a', level: 5, eventId: 'ta' }));
    ingest.record(makeEventInput(runId2, { sessionRowId: 'other-b', level: 5, eventId: 'tb' }));
    expect(
      ingest.record(makeEventInput(runId2, { sessionRowId: 'sess-run2', level: 5, eventId: 't3' })),
    ).toBeNull();

    // Explicit `at` timestamp works on another run.
    ingest.finalize(runId2, 'stopped', 77_777);
    expect(store.run(runId2)?.activityFinalizedAt).toBe(77_777);
  });

  it('bounds tracked session memory via LRU eviction without emitting duplicate capped notices', () => {
    const { store, bus, runId } = createFixture();
    const ingest = createActivityIngest({
      store,
      bus,
      caps: { trace: 1 },
      maxTrackedSessions: 2,
    });

    // Fill sess-a and trigger cap warning.
    expect(ingest.record(makeEventInput(runId, { sessionRowId: 'sess-a', level: 5, eventId: 'a1' }))).not.toBeNull();
    expect(ingest.record(makeEventInput(runId, { sessionRowId: 'sess-a', level: 5, eventId: 'a2' }))).toBeNull();

    // Fill sess-b and sess-c, evicting sess-a from the 2-entry LRU map.
    expect(ingest.record(makeEventInput(runId, { sessionRowId: 'sess-b', level: 5, eventId: 'b1' }))).not.toBeNull();
    expect(ingest.record(makeEventInput(runId, { sessionRowId: 'sess-c', level: 5, eventId: 'c1' }))).not.toBeNull();

    // Touching sess-b refreshes its LRU recency so sess-c is evicted next instead of sess-b.
    expect(ingest.record(makeEventInput(runId, { sessionRowId: 'sess-b', level: 5, eventId: 'b2' }))).toBeNull();
    expect(ingest.record(makeEventInput(runId, { sessionRowId: 'sess-d', level: 5, eventId: 'd1' }))).not.toBeNull();

    // Even if sess-a receives events again after eviction, deterministic sourceVersion prevents duplicate capped notices.
    expect(ingest.record(makeEventInput(runId, { sessionRowId: 'sess-a', level: 5, eventId: 'a3' }))).not.toBeNull();
    expect(ingest.record(makeEventInput(runId, { sessionRowId: 'sess-a', level: 5, eventId: 'a4' }))).toBeNull();

    const sessACapped = store
      .activityEvents(runId, { sessionRowId: 'sess-a', minLevel: 'warn', limit: 20 })
      .filter((ev) => ev.sdkType === 'supervisor.events_capped');
    expect(sessACapped).toHaveLength(1);
  });

  it('falls back to sdkType or "Activity event" when title is empty or whitespace-only so SQLite CHECK constraint never fails', () => {
    const { store, bus, runId } = createFixture();
    const ingest = createActivityIngest({ store, bus });

    const withSdkType = ingest.record(
      makeEventInput(runId, {
        eventId: 'sdk:blank-title-1',
        sdkType: '  tool.execution_start  ',
        title: '   \t\n  ',
      }),
    );
    expect(withSdkType).not.toBeNull();
    expect(withSdkType!.sdkType).toBe('tool.execution_start');
    expect(withSdkType!.title).toBe('tool.execution_start');

    const withBlankSdkType = ingest.record(
      makeEventInput(runId, {
        eventId: 'sdk:blank-title-2',
        sdkType: '   ',
        title: '',
      }),
    );
    expect(withBlankSdkType).not.toBeNull();
    expect(withBlankSdkType!.sdkType).toBe('unknown');
    expect(withBlankSdkType!.title).toBe('Activity event');
  });

  it('emits OTel factory.activity.events/capped counters, active traceId correlation, and high-signal span events', async () => {
    trace.disable();
    logs.disable();
    metrics.disable();
    propagation.disable();
    context.disable();

    const spans = new InMemorySpanExporter();
    const reader = new PeriodicExportingMetricReader({
      exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
      exportIntervalMillis: 60_000,
    });
    const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
      spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
      metricReaders: [reader],
      instrumentations: [],
    });

    try {
      const { store, bus, runId } = createFixture();
      const ingest = createActivityIngest({ store, bus, caps: { trace: 1 } });

      let activeTraceId = '';
      await domainOperation('run.session', { 'run.id': runId }, async () => {
        activeTraceId = trace.getActiveSpan()!.spanContext().traceId;
        const subEv = ingest.record(
          makeEventInput(runId, {
            eventId: 'subagent:sa-otel',
            sdkType: 'subagent.started',
            category: 'subagent',
            level: 3,
            title: 'Sub-agent started · Explore',
          }),
        );
        expect(subEv?.payload['traceId']).toBe(activeTraceId);

        // Trigger trace tier cap (cap=1 -> 2nd trace event emits factory.activity.capped)
        ingest.record(makeEventInput(runId, { eventId: 'tr-1', level: 5, sdkType: 'session.idle' }));
        ingest.record(makeEventInput(runId, { eventId: 'tr-2', level: 5, sdkType: 'session.idle' }));
      });

      const finished = spans.getFinishedSpans().find((s) => s.name === 'run.session');
      expect(finished).toBeDefined();
      const subSpanEvent = finished?.events.find((e) => e.name === 'activity.subagent.started');
      expect(subSpanEvent?.attributes).toMatchObject({
        'run.id': runId,
        'activity.category': 'subagent',
        'activity.level': 'info',
        'activity.runtime_source': 'factory_managed',
        'activity.sdk_type': 'subagent.started',
      });

      const collected = await reader.collect();
      const allMetrics = collected.resourceMetrics.scopeMetrics.flatMap((sm) => sm.metrics);
      const eventsCounter = allMetrics.find((m) => m.descriptor.name === 'factory.activity.events');
      const cappedCounter = allMetrics.find((m) => m.descriptor.name === 'factory.activity.capped');
      expect(eventsCounter).toBeDefined();
      expect(cappedCounter).toBeDefined();
      expect(
        cappedCounter?.dataPoints.some(
          (dp) => dp.attributes['activity.tier'] === 'trace' && dp.value === 1,
        ),
      ).toBe(true);
    } finally {
      await telemetry.shutdown();
      trace.disable();
      logs.disable();
      metrics.disable();
      propagation.disable();
      context.disable();
    }
  });
});
