import { context, logs, metrics, propagation, trace } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { AggregationTemporality, InMemoryMetricExporter, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { afterEach, expect, it, vi } from 'vitest';
import { createGitHubRest } from '../provider/github-rest.js';
import {
  classifyProviderOperation,
  recordProviderRateLimit,
  sanitizeProviderOperation,
} from '../provider/http.js';
import { recordSafeFailure } from './errors.js';
import {
  domainOperation,
  domainOperations,
  domainSyncOperation,
  markActiveDomainFailure,
  observeByocRunners,
  observeLocalSessions,
  observeMetadataOutbox,
  observeScheduler,
  recordActivityEvent,
  recordActivityTierCapped,
  recordAuthFlow,
  recordByocArtifactPublished,
  recordByocGatewayRestart,
  recordCapabilityOperation,
  recordCircuitBreak,
  recordConflictAttempt,
  recordDraftOutcome,
  recordEffectOutcome,
  recordJobFinished,
  recordJobStarted,
  recordLocalRetry,
  recordLocalToolCall,
  recordNetworkGuardBlock,
  recordPermissionDecision,
  recordRunStarted,
  recordRunTerminal,
  recordSessionFinished,
  recordSessionStarted,
  withGitHubJobExecuteSpan,
} from './domain.js';
import { startBackendTelemetry } from './sdk.js';

afterEach(() => {
  trace.disable();
  logs.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
  vi.restoreAllMocks();
});

it('records operation metrics and observes live scheduler state without leaking attributes', async () => {
  const reader = new PeriodicExportingMetricReader({
    exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
    exportIntervalMillis: 60_000,
  });
  const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
    metricReaders: [reader], instrumentations: [],
  });
  const stop = observeScheduler(() => ({ queued: 2, inFlight: 3 }));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    recordRunStarted('github_managed');
    recordRunTerminal('completed', 'github_managed');
    recordSessionStarted('planner', 'github_managed');
    recordSessionFinished('planner', 'success', 'github_managed');
    recordJobStarted('factory_managed');
    recordJobFinished('failed', 'factory_managed', 12);
    recordConflictAttempt('failed', 'automatic', 3);
    await domainOperation('provider.github.request', {
      url: 'secret-canary', 'run.id': '00000000-0000-4000-8000-000000000001',
    }, async () => ({ ok: false }), (r) => !r.ok);
    const collected = await reader.collect();
    const payload = JSON.stringify(collected);
    expect(payload).toContain('factory.domain.duration');
    expect(payload).toContain('factory.domain.operations');
    expect(payload).toContain('factory.run.started');
    expect(payload).toContain('factory.run.succeeded');
    expect(payload).toContain('factory.run.session.started');
    expect(payload).toContain('factory.run.session.finished');
    expect(payload).toContain('factory.job.started');
    expect(payload).toContain('factory.job.executions');
    expect(payload).toContain('factory.job.execution.duration');
    expect(payload).toContain('factory.merge.conflict.attempts');
    expect(payload).toContain('factory.merge.conflict.duration');
    expect(payload).toContain('factory.provider.request.duration');
    expect(payload).toContain('factory.job.queue.depth');
    expect(payload).toContain('factory.job.in_flight');
    expect(payload).toContain('failure');
    expect(payload).not.toContain('secret-canary');
    expect(payload).not.toContain('00000000-0000-4000-8000-000000000001');
  } finally {
    stop();
    await telemetry.shutdown();
  }
});

it('exports bounded nested domain operations and correlated safe failures', async () => {
  const spans = new InMemorySpanExporter();
  const logs = new InMemoryLogRecordExporter();
  const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logs })],
    instrumentations: [],
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    await expect(domainOperation('run.advance', { 'run.id': '00000000-0000-4000-8000-000000000001' }, () =>
      domainOperation('run.phase', { 'run.phase': 'planning', prompt: 'prompt-canary' }, () =>
        domainOperation('run.session', {}, async () => { throw new Error('secret-canary'); }),
      ),
    )).rejects.toThrow('secret-canary');
    const exported = spans.getFinishedSpans();
    expect(exported.map((span) => span.name)).toEqual(['run.session', 'run.phase', 'run.advance']);
    expect(exported[0]?.parentSpanContext?.spanId).toBe(exported[1]?.spanContext().spanId);
    expect(exported[1]?.attributes['run.phase']).toBe('planning');
    expect(exported[2]?.attributes['run.id']).toBe('00000000-0000-4000-8000-000000000001');
    expect(exported[2]?.attributes['operation.outcome']).toBe('failure');
    expect(exported.every((span) => span.status.code === 2)).toBe(true);
    expect(logs.getFinishedLogRecords().some((log) =>
      log.attributes['span_id'] === exported[0]?.spanContext().spanId)).toBe(true);
    expect(JSON.stringify([exported, logs.getFinishedLogRecords()])).not.toMatch(/prompt-canary|secret-canary/);
  } finally {
    await telemetry.shutdown();
  }
});

it('marks a recovered failure on its active run span', async () => {
  const spans = new InMemorySpanExporter();
  const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    instrumentations: [],
  });
  try {
    await domainOperation('run.advance', {}, async () => {
      markActiveDomainFailure();
    });
    expect(spans.getFinishedSpans()[0]?.status.code).toBe(2);
    expect(spans.getFinishedSpans()[0]?.attributes['operation.outcome']).toBe('failure');
  } finally {
    await telemetry.shutdown();
  }
});

it('keeps uncertain merge outcomes distinct from operation failures', async () => {
  const spans = new InMemorySpanExporter();
  const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    instrumentations: [],
  });
  try {
    await domainOperation('merge.execute', {}, async () => ({ status: 'uncertain' as const }),
      (result) => result.status === 'uncertain' ? 'uncertain' : false);
    expect(spans.getFinishedSpans()[0]?.status.code).toBe(0);
    expect(spans.getFinishedSpans()[0]?.attributes['operation.outcome']).toBe('uncertain');
  } finally {
    await telemetry.shutdown();
  }
});

it('exports GitHub job completion once with its terminal outcome, elapsed duration, exception, and correlated log', async () => {
  const spans = new InMemorySpanExporter();
  const logExporter = new InMemoryLogRecordExporter();
  const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
    instrumentations: [],
  });
  try {
    recordJobFinished('failed', 'github_managed', 12, { 'job.id': 'job-1', 'execution.id': 'exec-1' });
    const [span] = spans.getFinishedSpans();
    expect(span?.name).toBe('job.execute');
    expect(span?.status).toMatchObject({ code: 2, message: 'JOB_EXECUTION_FAILED' });
    expect(span?.attributes).toMatchObject({ 'job.runtime': 'github_managed', 'operation.outcome': 'failure' });
    expect(span?.events.some((e) => e.name === 'exception' && e.attributes?.['exception.message'] === 'JOB_EXECUTION_FAILED')).toBe(true);
    expect(span?.duration[0]).toBe(12);
    expect(logExporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
      severityText: 'ERROR',
      body: 'JOB_EXECUTION_FAILED',
      attributes: expect.objectContaining({
        'job.id': 'job-1',
        'execution.id': 'exec-1',
        'error.code': 'JOB_EXECUTION_FAILED',
        trace_id: span?.spanContext().traceId,
        span_id: span?.spanContext().spanId,
      }),
    }));

    // When called inside an active withGitHubJobExecuteSpan, records on the active span without creating a duplicate.
    spans.reset();
    logExporter.reset();
    await withGitHubJobExecuteSpan({ 'job.id': 'job-2', 'execution.id': 'exec-2' }, {}, async () => {
      recordJobFinished('failed', 'github_managed', 8, { 'job.id': 'job-2', 'execution.id': 'exec-2' });
    });
    const activeSpans = spans.getFinishedSpans();
    expect(activeSpans).toHaveLength(1);
    expect(activeSpans[0]?.name).toBe('job.execute');
    expect(activeSpans[0]?.status).toMatchObject({ code: 2, message: 'JOB_EXECUTION_FAILED' });
    expect(activeSpans[0]?.events.some((e) => e.name === 'exception' && e.attributes?.['exception.message'] === 'JOB_EXECUTION_FAILED')).toBe(true);
    expect(logExporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
      severityText: 'ERROR',
      body: 'JOB_EXECUTION_FAILED',
      attributes: expect.objectContaining({
        'job.id': 'job-2',
        'execution.id': 'exec-2',
        trace_id: activeSpans[0]?.spanContext().traceId,
        span_id: activeSpans[0]?.spanContext().spanId,
      }),
    }));

    // Normal completion, markActiveDomainFailure, and thrown exception inside withGitHubJobExecuteSpan:
    spans.reset();
    const triggerSpan = trace.getTracer('test').startSpan('job.schedule');
    triggerSpan.end();
    await withGitHubJobExecuteSpan(
      { 'job.id': 'job-ok' },
      { links: [{ context: triggerSpan.spanContext() }] },
      async () => 'done',
    );
    await withGitHubJobExecuteSpan({ 'job.id': 'job-marked-fail' }, {}, async () => {
      markActiveDomainFailure();
    });
    await expect(
      withGitHubJobExecuteSpan({ 'job.id': 'job-thrown' }, {}, async () => {
        throw Object.assign(new Error('secret-job-error'), { code: 'PROVIDER_ERROR' });
      }),
    ).rejects.toThrow('secret-job-error');

    const extraSpans = spans.getFinishedSpans().filter((s) => s.name === 'job.execute');
    expect(extraSpans).toHaveLength(3);
    expect(extraSpans[0]?.attributes['operation.outcome']).toBe('success');
    expect(extraSpans[0]?.links).toHaveLength(1);
    expect(extraSpans[1]?.attributes['operation.outcome']).toBe('failure');
    expect(extraSpans[2]?.attributes['operation.outcome']).toBe('failure');
    expect(extraSpans[2]?.status).toMatchObject({ code: 2, message: 'PROVIDER_ERROR' });
  } finally {
    await telemetry.shutdown();
  }
});

it('marks a malformed provider response as a failed span without exporting its body', async () => {
  const spans = new InMemorySpanExporter();
  const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })], instrumentations: [],
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const rest = createGitHubRest({ token: 'test-token', fetcher: vi.fn(async () => new Response('body-canary')) });
  try {
    await expect(rest.request('GET', '/test')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    expect(spans.getFinishedSpans()[0]?.status.code).toBe(2);
    expect(JSON.stringify(spans.getFinishedSpans())).not.toContain('body-canary');
  } finally {
    await telemetry.shutdown();
  }
});

it('marks accepted GitHub rate-limit responses as provider failures without exporting request secrets', async () => {
  const spans = new InMemorySpanExporter();
  const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    instrumentations: [],
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const rest = createGitHubRest({
    token: 'ghu_secret_canary',
    fetcher: vi.fn(async () => new Response('', {
      status: 403,
      headers: { 'retry-after': '9', 'x-ratelimit-remaining': '4999' },
    })),
    now: () => 1_800_000_000_000,
    sleep: async () => {},
  });
  try {
    await expect(rest.request('POST', '/repos/org/repo/pulls/1/merge', { acceptedStatuses: [403] }))
      .rejects.toMatchObject({ code: 'RATE_LIMITED' });
    const exported = spans.getFinishedSpans();
    expect(exported).toHaveLength(1);
    expect(exported[0]?.status.code).toBe(2);
    expect(exported[0]?.attributes).toMatchObject({
      'provider.name': 'github',
      'provider.operation': 'pulls.post',
      'http.response.status_code': 403,
      'provider.rate_limited': true,
      'provider.retry_after_s': 9,
    });
    expect(JSON.stringify(exported)).not.toMatch(/ghu_secret_canary|api\.github\.com|org\/repo/);
  } finally {
    await telemetry.shutdown();
  }
});

it('classifies provider operations safely and records rate-limit telemetry', async () => {
  const spans = new InMemorySpanExporter();
  const logExporter = new InMemoryLogRecordExporter();
  const reader = new PeriodicExportingMetricReader({
    exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
    exportIntervalMillis: 60_000,
  });
  const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
    metricReaders: [reader],
    instrumentations: [],
  });
  try {
    expect(sanitizeProviderOperation('issues.list')).toBe('issues.list');
    expect(sanitizeProviderOperation('invalid operation with spaces')).toBe('other');
    expect(classifyProviderOperation('POST', 'https://api.github.com/graphql')).toBe('graphql');
    expect(classifyProviderOperation('GET', 'https://api.github.com/repos/org/repo/git/trees/abc')).toBe('git_trees.get');
    expect(classifyProviderOperation('GET', 'https://api.github.com/repos/org/repo/git/refs/heads/main')).toBe('git_refs.get');
    expect(classifyProviderOperation('GET', 'https://api.github.com/repos/org/repo/contents/a.txt')).toBe('git_content.get');
    expect(classifyProviderOperation('GET', 'https://api.github.com/repos/org/repo/commits')).toBe('git_commits.get');
    expect(classifyProviderOperation('123', 'http://[invalid')).toBe('rest.other');

    await domainOperation('provider.github.request', {}, async () => {
      recordProviderRateLimit('github', 'issues.list', 30);
    });
    const collected = await reader.collect();
    expect(JSON.stringify(collected)).toContain('factory.provider.request.rate_limited');
    const warnLog = logExporter.getFinishedLogRecords().find((r) => r.body === 'PROVIDER_RATE_LIMITED');
    expect(warnLog?.attributes).toMatchObject({
      'provider.name': 'github',
      'provider.operation': 'issues.list',
      'provider.rate_limited': true,
      'provider.retry_after_s': 30,
    });
  } finally {
    await telemetry.shutdown();
  }
});

it('preserves opaque correlation IDs on domain spans while stripping them from metrics', async () => {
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
  const ids = {
    'run.id': 'run-opaque-001',
    'session.id': 'sess-opaque-002',
    'job.id': 'job-opaque-003',
    'execution.id': 'exec-opaque-004',
    'runner.id': 'runner-opaque-005',
    'pairing.id': 'pair-opaque-006',
    'connection.id': 'conn-opaque-007',
  } as const;
  try {
    await domainOperation('job.execute', {
      ...ids,
      'job.runtime': 'factory_managed',
      prompt: 'secret-prompt-canary',
      token: 'ghp_secretcanary1234567890',
    }, async () => 'ok');

    const [span] = spans.getFinishedSpans();
    expect(span?.name).toBe('job.execute');
    expect(span?.attributes).toMatchObject({
      ...ids,
      'job.runtime': 'factory_managed',
      'operation.outcome': 'success',
    });
    expect(span?.attributes['prompt']).toBeUndefined();
    expect(span?.attributes['token']).toBeUndefined();

    const collected = await reader.collect();
    const metricPayload = JSON.stringify(collected);
    expect(metricPayload).toContain('factory.domain.duration');
    expect(metricPayload).toContain('factory.domain.operations');
    expect(metricPayload).toContain('factory_managed');
    for (const idValue of Object.values(ids)) {
      expect(metricPayload).not.toContain(idValue);
    }
    expect(metricPayload).not.toContain('secret-prompt-canary');
    expect(metricPayload).not.toContain('ghp_secretcanary1234567890');
  } finally {
    await telemetry.shutdown();
  }
});

it('emits domain counters, histograms, and gauges across all backend domains with clean unsubscription', async () => {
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
  const stopLocal = observeLocalSessions(() => ({ queued: 1, active: 2 }));
  const stopLocal2 = observeLocalSessions(() => ({ queued: 0, active: 1 }));
  const stopByoc = observeByocRunners(() => 3);
  const stopByoc2 = observeByocRunners(() => 1);
  const stopOutbox = observeMetadataOutbox(() => 4);
  const stopOutbox2 = observeMetadataOutbox(() => 2);
  const stopSched = observeScheduler(() => ({ queued: 1, inFlight: 1 }));
  const stopSched2 = observeScheduler(() => ({ queued: 2, inFlight: 0 }));
  try {
    expect(domainOperations).toContain('artifact_branch.cas');
    expect(domainOperations).toContain('effect.reserve');
    expect(domainOperations).toContain('effect.perform');
    expect(domainOperations).toContain('effect.confirm');
    expect(domainOperations).toContain('job.tick');
    expect(domainOperations).toContain('job.draft_publish');
    expect(domainOperations).toContain('job.sync');
    expect(domainOperations).toContain('byoc.pairing');
    expect(domainOperations).toContain('byoc.copilot_grant');
    expect(domainOperations).toContain('byoc.gateway.spawn');
    expect(domainOperations).toContain('byoc.gateway.restart');
    expect(domainOperations).toContain('byoc.artifact.publish');
    expect(domainOperations).toContain('byoc.lease');
    expect(domainOperations).toContain('byoc.token');
    expect(domainOperations).toContain('byoc.mcp_call');
    expect(domainOperations).toContain('capability.operation');
    expect(domainOperations).toContain('mcp.list_tools');
    expect(domainOperations).toContain('capability.ai_generate');
    expect(domainOperations).toContain('auth.oauth');
    expect(domainOperations).toContain('auth.device_flow');
    expect(domainOperations).toContain('copilot.catalog');
    expect(domainOperations).toContain('work_item.draft');
    expect(domainOperations).toContain('work_item.draft_field');
    expect(domainOperations).toContain('repo.sync');
    expect(domainOperations).toContain('repo.access_check');
    expect(domainOperations).toContain('metadata.sync');
    expect(domainOperations).toContain('attachment.upload');
    expect(domainOperations).toContain('attachment.recheck');
    expect(domainOperations).toContain('desktop.sidecar.ipc');

    recordEffectOutcome('create_issue', 'needs_recovery');
    recordEffectOutcome('merge_pull', 'abandoned');
    recordActivityEvent('tool', 'info', 'factory_managed');
    recordActivityTierCapped('trace', 'byoc');
    recordLocalToolCall('powershell', true);
    recordLocalToolCall('edit', false);
    recordPermissionDecision('shell', 'reject');
    recordLocalRetry('stalled');
    recordCircuitBreak('tool_error', 'LOCAL_TOOL_ERROR_LOOP');
    recordByocGatewayRestart('GATEWAY_EXITED');
    recordByocArtifactPublished('success');
    recordCapabilityOperation('agent', 'create', 'success');
    recordNetworkGuardBlock('PRIVATE_ADDRESS');
    recordDraftOutcome('work_item', 'success');
    recordDraftOutcome('field', 'failure', 'timeout');
    recordAuthFlow('github', 'authorized');

    await domainOperation('mcp.list_tools', { 'mcp.id': 'mcp-1' }, async () => []);
    await domainOperation('work_item.draft', { 'connection.id': 'conn-1' }, async () => ({}));
    await domainOperation('copilot.catalog', {}, async () => ({}));
    await domainOperation('repo.sync', { 'connection.id': 'conn-1' }, async () => ({}));

    const collected = await reader.collect();
    const payload = JSON.stringify(collected);
    for (const metricName of [
      'factory.effect.outcomes',
      'factory.local.tool.calls',
      'factory.local.permission.decisions',
      'factory.local.retries',
      'factory.local.circuit_breaks',
      'factory.local.sessions.queued',
      'factory.local.sessions.active',
      'factory.byoc.runners.connected',
      'factory.byoc.gateway.restarts',
      'factory.byoc.artifacts.published',
      'factory.capability.operations',
      'factory.capability.network_blocked',
      'factory.draft.outcomes',
      'factory.draft.duration',
      'factory.auth.flows',
      'factory.mcp.probe.duration',
      'factory.copilot.catalog.duration',
      'factory.repo.sync.duration',
      'factory.metadata.outbox.depth',
    ]) {
      expect(payload).toContain(metricName);
    }
    expect(payload).toContain('needs_recovery');
    expect(payload).toContain('abandoned');
    expect(payload).not.toContain('mcp-1');
    expect(payload).not.toContain('conn-1');

    // Unsubscribing zeroes out observed gauges so test runs never leak callbacks.
    stopLocal();
    stopLocal2();
    stopByoc();
    stopByoc2();
    stopOutbox();
    stopOutbox2();
    stopSched();
    stopSched2();
    const afterStop = await reader.collect();
    const gaugePoints = afterStop.resourceMetrics.scopeMetrics
      .flatMap((sm) => sm.metrics)
      .filter((m) => m.descriptor.name === 'factory.byoc.runners.connected'
        || m.descriptor.name === 'factory.local.sessions.active'
        || m.descriptor.name === 'factory.metadata.outbox.depth');
    for (const metric of gaugePoints) {
      expect(metric.dataPoints.every((dp) => dp.value === 0)).toBe(true);
    }
  } finally {
    stopLocal();
    stopLocal2();
    stopByoc();
    stopByoc2();
    stopOutbox();
    stopOutbox2();
    stopSched();
    stopSched2();
    await telemetry.shutdown();
  }
});

it('records normalized SafeErrorInfo from thrown errors instead of opaque DOMAIN_OPERATION_FAILED', async () => {
  const spans = new InMemorySpanExporter();
  const logExporter = new InMemoryLogRecordExporter();
  const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
    instrumentations: [],
  });
  class CustomDomainError extends Error {
    readonly code = 'CUSTOM_RETRYABLE_CODE';
    constructor() {
      super('sensitive-error-message-ghp_secret1234567890');
      this.name = 'CustomDomainError';
    }
  }
  try {
    await expect(
      domainOperation('effect.perform', { 'run.id': 'run-err-1', 'effect.kind': 'create_issue' }, async () => {
        throw new CustomDomainError();
      }),
    ).rejects.toThrow(CustomDomainError);

    const [span] = spans.getFinishedSpans();
    expect(span?.name).toBe('effect.perform');
    expect(span?.status).toMatchObject({ code: 2, message: 'CUSTOM_RETRYABLE_CODE' });
    const excEvent = span?.events.find((e) => e.name === 'exception');
    expect(excEvent?.attributes?.['exception.type']).toBe('CustomDomainError');
    expect(excEvent?.attributes?.['exception.message']).toBe('CUSTOM_RETRYABLE_CODE');
    expect(typeof excEvent?.attributes?.['exception.stacktrace']).toBe('string');

    const log = logExporter.getFinishedLogRecords().find((r) => r.body === 'OPERATION_FAILED');
    expect(log?.attributes).toMatchObject({
      'operation.name': 'effect.perform',
      'error.type': 'CustomDomainError',
      'error.code': 'CUSTOM_RETRYABLE_CODE',
      'run.id': 'run-err-1',
    });
    expect(Array.isArray(log?.attributes['error.frames'])).toBe(true);
    expect((log?.attributes['error.frames'] as string[]).length).toBeGreaterThan(0);
    expect(JSON.stringify([span, log])).not.toContain('sensitive-error-message');
    expect(JSON.stringify([span, log])).not.toContain('ghp_secret1234567890');
  } finally {
    await telemetry.shutdown();
  }
});

it('records domainSyncOperation spans, metrics, and logFailure=false error handling cleanly', async () => {
  const spans = new InMemorySpanExporter();
  const logExporter = new InMemoryLogRecordExporter();
  const reader = new PeriodicExportingMetricReader({
    exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
    exportIntervalMillis: 60_000,
  });
  const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
    metricReaders: [reader],
    instrumentations: [],
  });
  try {
    expect(domainSyncOperation('effect.reserve', { 'run.id': 'run-sync-1', 'effect.kind': 'create_issue' }, () => 42)).toBe(42);
    expect(() => domainSyncOperation('capability.operation', { 'agent.id': 'agent-1' }, () => {
      throw Object.assign(new Error('secret'), { code: 'INVALID_AGENT' });
    }, false)).toThrow();
    expect(() => domainSyncOperation('byoc.pairing', { 'pairing.id': 'pair-1' }, () => {
      throw Object.assign(new Error('secret'), { code: 'PAIRING_FAILED' });
    }, true)).toThrow();
    domainSyncOperation('repo.sync', {}, () => {
      markActiveDomainFailure();
    });
    await expect(domainOperation('work_item.draft_field', {}, async () => {
      throw Object.assign(new Error('secret'), { code: 'INVALID_REQUEST' });
    }, () => false, false)).rejects.toThrow();

    recordRunTerminal('failed', 'factory_managed');
    recordRunTerminal('stopped', 'factory_managed');
    recordRunTerminal('rejected', 'factory_managed');
    recordRunTerminal('planning', 'factory_managed');
    recordByocGatewayRestart('SETTINGS_RESTART');
    recordCapabilityOperation('skill', 'create');
    recordJobFinished('succeeded', 'github_managed', 4);
    markActiveDomainFailure();

    const finished = spans.getFinishedSpans();
    expect(finished.map((s) => s.name)).toEqual([
      'effect.reserve', 'capability.operation', 'byoc.pairing', 'repo.sync', 'work_item.draft_field', 'job.execute',
    ]);
    expect(finished[1]?.status).toMatchObject({ code: 2, message: 'INVALID_AGENT' });
    expect(finished[2]?.status).toMatchObject({ code: 2, message: 'PAIRING_FAILED' });
    expect(finished[3]?.attributes['operation.outcome']).toBe('failure');
    expect(finished[4]?.status).toMatchObject({ code: 2, message: 'INVALID_REQUEST' });
    const loggedCodes = logExporter.getFinishedLogRecords().map((r) => r.attributes['error.code']);
    expect(loggedCodes).toContain('PAIRING_FAILED');
    expect(loggedCodes).not.toContain('INVALID_AGENT');
    expect(loggedCodes).not.toContain('INVALID_REQUEST');

    const collected = await reader.collect();
    const payload = JSON.stringify(collected);
    expect(payload).toContain('factory.run.failed');
    expect(payload).toContain('factory.run.stopped');
    expect(payload).toContain('factory.run.rejected');
    expect(payload).toContain('factory.repo.sync.duration');
    expect(payload).toContain('factory.draft.duration');
  } finally {
    await telemetry.shutdown();
  }
});

it('keeps byoc.restart_attempt on spans while stripping it from domain and restart metrics', async () => {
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
    domainSyncOperation('byoc.gateway.spawn', {
      'byoc.event': 'spawn',
      'byoc.restart_attempt': 17,
    }, () => undefined);
    domainSyncOperation('byoc.gateway.spawn', {
      'byoc.event': 'spawn',
      'byoc.restart_attempt': 18,
    }, () => undefined);
    recordByocGatewayRestart('GATEWAY_EXITED');
    recordByocGatewayRestart('GATEWAY_EXITED');

    const finished = spans.getFinishedSpans();
    expect(finished.map((s) => s.attributes['byoc.restart_attempt'])).toEqual([17, 18]);

    const collected = await reader.collect();
    const allMetrics = collected.resourceMetrics.scopeMetrics.flatMap((sm) => sm.metrics);
    const domainOps = allMetrics.find((m) => m.descriptor.name === 'factory.domain.operations');
    const domainDur = allMetrics.find((m) => m.descriptor.name === 'factory.domain.duration');
    const restarts = allMetrics.find((m) => m.descriptor.name === 'factory.byoc.gateway.restarts');

    expect(domainOps?.dataPoints).toHaveLength(1);
    expect(domainOps?.dataPoints[0]?.attributes).not.toHaveProperty('byoc.restart_attempt');
    expect(domainOps?.dataPoints[0]?.value).toBe(2);
    expect(domainDur?.dataPoints).toHaveLength(1);
    expect(domainDur?.dataPoints[0]?.attributes).not.toHaveProperty('byoc.restart_attempt');
    expect(restarts?.dataPoints).toHaveLength(1);
    expect(restarts?.dataPoints[0]?.attributes).toEqual({ 'reason.code': 'GATEWAY_EXITED' });
    expect(restarts?.dataPoints[0]?.value).toBe(2);
  } finally {
    await telemetry.shutdown();
  }
});

it('marks domain operations as failed when recordSafeFailure is called on the active span without rethrowing', async () => {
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
    await domainOperation('repo.access_check', { 'connection.id': 'conn-1' }, async () => {
      recordSafeFailure('REPOSITORY_ACCESS_CHECK_FAILED');
      markActiveDomainFailure();
    });
    domainSyncOperation('byoc.gateway.spawn', { 'byoc.event': 'spawn' }, () => {
      recordSafeFailure('GATEWAY_SPAWN_ERROR');
    });

    const [asyncSpan, syncSpan] = spans.getFinishedSpans();
    expect(asyncSpan?.status).toMatchObject({ code: 2, message: 'REPOSITORY_ACCESS_CHECK_FAILED' });
    expect(asyncSpan?.attributes['operation.outcome']).toBe('failure');
    expect(syncSpan?.status).toMatchObject({ code: 2, message: 'GATEWAY_SPAWN_ERROR' });
    expect(syncSpan?.attributes['operation.outcome']).toBe('failure');

    const collected = await reader.collect();
    const ops = collected.resourceMetrics.scopeMetrics
      .flatMap((sm) => sm.metrics)
      .find((m) => m.descriptor.name === 'factory.domain.operations');
    expect(ops?.dataPoints.every((dp) => dp.attributes['operation.outcome'] === 'failure')).toBe(true);
  } finally {
    await telemetry.shutdown();
  }
});
