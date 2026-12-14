import { context, logs, metrics, propagation, trace } from '@opentelemetry/api';
import Fastify from 'fastify';
import { afterEach, expect, it } from 'vitest';
import { startBackendTelemetry } from '../telemetry/sdk.js';
import { ApiFailure, sendProblem } from './problems.js';

afterEach(() => {
  trace.disable();
  logs.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
});

async function problemFor(failure: ApiFailure) {
  const app = Fastify();
  app.setErrorHandler(sendProblem);
  app.get('/', () => { throw failure; });
  try {
    return await app.inject('/');
  } finally {
    await app.close();
  }
}

it('includes field errors only when a failure has them', async () => {
  const invalid = await problemFor(new ApiFailure('INVALID_SKILL', undefined, [{ field: 'name', code: 'NAME_INVALID' }]));
  expect(invalid.statusCode).toBe(422);
  expect(invalid.headers['content-type']).toContain('application/problem+json');
  expect(invalid.json()).toEqual({
    type: 'about:blank', title: 'Skill is invalid', status: 422, code: 'INVALID_SKILL', requestId: expect.any(String),
    fields: [{ field: 'name', code: 'NAME_INVALID' }],
  });
  const changed = await problemFor(new ApiFailure('SKILL_CHANGED'));
  expect(changed.statusCode).toBe(409);
  expect(changed.json()).not.toHaveProperty('fields');
  expect((await problemFor(new ApiFailure('INVALID_SKILL', undefined, []))).json()).not.toHaveProperty('fields');
});

it('returns the existing ID only when a failure has one', async () => {
  const taken = await problemFor(new ApiFailure('SKILL_NAME_TAKEN', undefined, undefined, 'skill-1'));
  expect(taken.statusCode).toBe(409);
  expect(taken.json()).toMatchObject({ code: 'SKILL_NAME_TAKEN', existingId: 'skill-1' });
  expect((await problemFor(new ApiFailure('SKILL_NAME_TAKEN'))).json()).not.toHaveProperty('existingId');
});

it('marks recorded effect failures without marking ordinary problems', async () => {
  const failed = new ApiFailure('RATE_LIMITED');
  failed.effectFailed = true;
  expect((await problemFor(failed)).headers['x-effect-state']).toBe('failed');
  expect((await problemFor(new ApiFailure('RATE_LIMITED'))).headers['x-effect-state']).toBeUndefined();
});

it('maps artifact branch conflict codes to 409 problem responses', async () => {
  const drifted = await problemFor(new ApiFailure('ARTIFACT_BRANCH_DRIFTED'));
  expect(drifted.statusCode).toBe(409);
  expect(drifted.json()).toMatchObject({
    status: 409,
    code: 'ARTIFACT_BRANCH_DRIFTED',
    title: 'Artifact branch has drifted',
  });

  const recovery = await problemFor(new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY'));
  expect(recovery.statusCode).toBe(409);
  expect(recovery.json()).toMatchObject({
    status: 409,
    code: 'ARTIFACT_BRANCH_NEEDS_RECOVERY',
    title: 'Artifact branch needs recovery',
  });
});

it('maps scheduled job problem codes to their expected HTTP statuses', async () => {
  const cases = [
    ['JOB_NAME_TAKEN', 409],
    ['JOB_CHANGED', 409],
    ['JOB_RUN_ALREADY_ACTIVE', 409],
    ['JOB_INVALID_YAML', 422],
    ['JOB_DRAFT_ALREADY_RESOLVED', 409],
  ] as const;

  for (const [code, expectedStatus] of cases) {
    const response = await problemFor(new ApiFailure(code));
    expect(response.statusCode).toBe(expectedStatus);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.json()).toMatchObject({ status: expectedStatus, code });
  }
});

it('emits correlated warn logs without erroring spans for 4xx problems while marking 5xx spans ERROR with safe frames', async () => {
  const telemetry = startBackendTelemetry({ NODE_ENV: 'test', OTEL_TRACES_SAMPLER: 'always_on' }, { instrumentations: [] });
  const app = Fastify();
  app.setErrorHandler(sendProblem);
  app.get('/conflict', () => { throw new ApiFailure('RUN_ALREADY_ACTIVE'); });
  app.get('/crash', () => { throw new TypeError('ghp_1234567890abcdefghij leaked secret'); });
  try {
    const tracer = trace.getTracer('test');
    let conflictSpanId = '';
    let conflictTraceId = '';
    const conflict = await tracer.startActiveSpan('GET /conflict', async (span) => {
      conflictSpanId = span.spanContext().spanId;
      conflictTraceId = span.spanContext().traceId;
      try {
        return await app.inject('/conflict');
      } finally {
        span.end();
      }
    });
    expect(conflict.statusCode).toBe(409);

    let crashSpanId = '';
    const crash = await tracer.startActiveSpan('GET /crash', async (span) => {
      crashSpanId = span.spanContext().spanId;
      try {
        return await app.inject('/crash');
      } finally {
        span.end();
      }
    });
    expect(crash.statusCode).toBe(500);

    await telemetry.forceFlush();
    const logRecords = telemetry.sink.query({ signal: 'log' });
    const traceRecords = telemetry.sink.query({ signal: 'trace' });

    const conflictLog = logRecords.find((r) => r.signal === 'log' && r.event === 'HTTP_CLIENT_PROBLEM');
    expect(conflictLog).toBeDefined();
    if (conflictLog?.signal !== 'log') throw new Error('expected log');
    expect(conflictLog.level).toBe('warn');
    expect(conflictLog.traceId).toBe(conflictTraceId);
    expect(conflictLog.spanId).toBe(conflictSpanId);
    expect(conflictLog.attrs['http.response.status_code']).toBe(409);
    expect(conflictLog.attrs['reason.code']).toBe('RUN_ALREADY_ACTIVE');
    expect(conflictLog.error).toMatchObject({
      type: 'ApiFailure',
      code: 'RUN_ALREADY_ACTIVE',
    });
    expect(conflictLog.error?.frames?.some((f) => f.includes('src/server/http/problems.test.ts:'))).toBe(true);

    const conflictSpan = traceRecords.find((r) => r.signal === 'trace' && r.spanId === conflictSpanId);
    expect(conflictSpan).toBeDefined();
    if (conflictSpan?.signal !== 'trace') throw new Error('expected trace');
    expect(conflictSpan.status).not.toBe('error');
    expect(conflictSpan.error).toBeUndefined();

    const crashLog = logRecords.find((r) => r.signal === 'log' && r.error?.type === 'TypeError');
    expect(crashLog).toBeDefined();
    if (crashLog?.signal !== 'log') throw new Error('expected log');
    expect(crashLog.level).toBe('error');
    expect(crashLog.attrs['http.response.status_code']).toBe(500);
    expect(crashLog.error).toMatchObject({
      type: 'TypeError',
      code: 'INTERNAL_ERROR',
    });
    expect(crashLog.error?.frames?.some((f) => f.includes('src/server/http/problems.test.ts:'))).toBe(true);

    const crashSpan = traceRecords.find((r) => r.signal === 'trace' && r.spanId === crashSpanId);
    expect(crashSpan).toBeDefined();
    if (crashSpan?.signal !== 'trace') throw new Error('expected trace');
    expect(crashSpan.status).toBe('error');
    expect(crashSpan.error?.type).toBe('TypeError');
    expect(crashSpan.error?.code).toBe('INTERNAL_ERROR');
    expect(crashSpan.error?.frames?.some((f) => f.includes('src/server/http/problems.test.ts:'))).toBe(true);

    const serialized = JSON.stringify({ logRecords, traceRecords });
    expect(serialized).not.toContain('ghp_1234567890abcdefghij');
    expect(serialized).not.toContain('leaked secret');
  } finally {
    await app.close();
    await telemetry.shutdown();
  }
});
