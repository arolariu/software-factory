import * as fs from 'node:fs';
import { context, logs, metrics, propagation, SpanStatusCode, trace } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { afterEach, expect, it, vi } from 'vitest';
import { startBackendTelemetry } from '../../telemetry/sdk.js';
import { createSdk, raceWithAbort, startCopilotRuntime, withCopilotRuntime, type Runtime, type RuntimeOptions } from './runtime.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    mkdtempDisposableSync: vi.fn((...args: Parameters<typeof actual.mkdtempDisposableSync>) =>
      actual.mkdtempDisposableSync(...args)),
  };
});

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

function runtime(): Runtime {
  return {
    start: vi.fn(async () => {}), forceStop: vi.fn(async () => {}),
    getAuthStatus: async () => ({ isAuthenticated: true, authType: 'token' }),
    listModels: async () => [],
  };
}

it('does not construct a runtime when already cancelled', async () => {
  const create = vi.fn(async () => runtime());
  await expect(withCopilotRuntime('fixture', create, async () => {}, 85_000, 20_000, AbortSignal.abort()))
    .rejects.toMatchObject({ name: 'AbortError' });
  expect(create).not.toHaveBeenCalled();
});

it('passes only allowlisted isolation env vars and exposes startCopilotRuntime alias', async () => {
  let capturedOptions: RuntimeOptions | undefined;
  const previousSecret = process.env['GITHUB_TOKEN'];
  process.env['GITHUB_TOKEN'] = 'ghp_must_not_leak';
  try {
    const out = await startCopilotRuntime('fixture', async (options) => {
      capturedOptions = options;
      return runtime();
    }, async () => 'isolated');
    expect(out).toBe('isolated');
    expect(capturedOptions).toBeDefined();
    expect(Object.keys(capturedOptions!.env).sort()).toEqual(['PATH', 'SystemRoot', 'TEMP', 'TMP']);
    expect(capturedOptions!.env['GITHUB_TOKEN']).toBeUndefined();
  } finally {
    if (previousSecret === undefined) delete process.env['GITHUB_TOKEN'];
    else process.env['GITHUB_TOKEN'] = previousSecret;
  }
});

it('stops a runtime constructed after cancellation and never starts it', async () => {
  const pending = Promise.withResolvers<Runtime>();
  const client = runtime();
  const controller = new AbortController();
  const result = withCopilotRuntime('fixture', () => pending.promise, async () => {}, 85_000, 20_000, controller.signal);
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  pending.resolve(client);
  await vi.waitFor(() => expect(client.forceStop).toHaveBeenCalledOnce());
  expect(client.start).not.toHaveBeenCalled();
});

it('stops startup on cancellation and stops again if startup completes late', async () => {
  const starting = Promise.withResolvers<void>();
  const client = runtime();
  vi.mocked(client.start).mockReturnValue(starting.promise);
  const read = vi.fn(async () => {});
  const controller = new AbortController();
  const result = withCopilotRuntime('fixture', async () => client, read, 85_000, 20_000, controller.signal);
  await vi.waitFor(() => expect(client.start).toHaveBeenCalledOnce());
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  expect(client.forceStop).toHaveBeenCalledOnce();
  starting.resolve();
  await vi.waitFor(() => expect(client.forceStop).toHaveBeenCalledTimes(2));
  expect(read).not.toHaveBeenCalled();
});

it('retains the startup deadline and ignores a late startup failure', async () => {
  vi.useFakeTimers();
  try {
    const starting = Promise.withResolvers<void>();
    const client = runtime();
    vi.mocked(client.start).mockReturnValue(starting.promise);
    const read = vi.fn(async () => {});
    const result = withCopilotRuntime('fixture', async () => client, read, 85_000, 20_000);
    const assertion = expect(result).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(19_999);
    expect(client.forceStop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
    starting.reject(new Error('late startup failure'));
    await vi.advanceTimersByTimeAsync(0);
    expect(client.forceStop).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('aborts the reader, clears its deadline, and stops on cancellation', async () => {
  vi.useFakeTimers();
  try {
    const client = runtime();
    const pending = Promise.withResolvers<void>();
    let readSignal: AbortSignal | undefined;
    const controller = new AbortController();
    const result = withCopilotRuntime('fixture', async () => client, async (_client, signal) => {
      readSignal = signal;
      return pending.promise;
    }, 85_000, 20_000, controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(readSignal).toBeDefined();
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(readSignal?.aborted).toBe(true);
    expect(client.forceStop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    pending.reject(new Error('late failure'));
    await vi.advanceTimersByTimeAsync(0);
  } finally { vi.useRealTimers(); }
});

it('creates a Copilot SDK client with isolated empty-mode options', async () => {
  const client = await createSdk({
    gitHubToken: 'ghu_fixture', useLoggedInUser: false, mode: 'empty',
    workingDirectory: process.cwd(), baseDirectory: process.cwd(), env: {}, logLevel: 'none',
  });
  expect(typeof client.start).toBe('function');
  expect(typeof client.forceStop).toBe('function');
  expect(typeof client.getAuthStatus).toBe('function');
  expect(typeof client.listModels).toBe('function');
});

it('throws TimeoutError when an absolute deadline expires as the reader completes', async () => {
  vi.useFakeTimers();
  const client = runtime();
  const running = withCopilotRuntime('fixture', async () => client, async () => {
    await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
    return 'too-late';
  }, 10, 10, true);
  const failure = expect(running).rejects.toMatchObject({ name: 'TimeoutError' });
  await vi.advanceTimersByTimeAsync(10);
  await failure;
  expect(client.forceStop).toHaveBeenCalledOnce();
});

it('warns without failing when forceStop or temp directory removal throws', async () => {
  const actualMk = (await vi.importActual<typeof import('node:fs')>('node:fs')).mkdtempDisposableSync;
  vi.mocked(fs.mkdtempDisposableSync).mockImplementationOnce((prefix) => {
    const real = actualMk(prefix);
    return {
      path: real.path,
      remove() {
        real.remove();
        throw new Error('EBUSY');
      },
      [Symbol.dispose]() { real.remove(); },
    };
  });
  const client = runtime();
  vi.mocked(client.forceStop).mockRejectedValueOnce(new Error('stop failed'));
  const exporter = new InMemoryLogRecordExporter();
  const spanExporter = new InMemorySpanExporter();
  const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
    logRecordProcessors: [new SimpleLogRecordProcessor({ exporter })],
    spanProcessors: [new SimpleSpanProcessor({ exporter: spanExporter })],
    instrumentations: [],
  });
  try {
    let parentTraceId = '';
    let parentSpanId = '';
    await trace.getTracer('test').startActiveSpan('copilot.catalog', async (span) => {
      parentTraceId = span.spanContext().traceId;
      parentSpanId = span.spanContext().spanId;
      try {
        await expect(withCopilotRuntime('fixture', async () => client, async () => 'done')).resolves.toBe('done');
      } finally {
        span.end();
      }
    });
    expect(exporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
      severityText: 'WARN',
      body: 'COPILOT_RUNTIME_CLEANUP_UNCONFIRMED',
      attributes: expect.objectContaining({
        'reason.code': 'COPILOT_RUNTIME_CLEANUP_UNCONFIRMED',
        trace_id: parentTraceId,
        span_id: parentSpanId,
      }),
    }));
    expect(exporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
      severityText: 'WARN',
      body: 'COPILOT_RUNTIME_DIRECTORY_CLEANUP_FAILED',
      attributes: expect.objectContaining({
        'reason.code': 'COPILOT_RUNTIME_DIRECTORY_CLEANUP_FAILED',
        trace_id: parentTraceId,
        span_id: parentSpanId,
      }),
    }));
    const finishedSpan = spanExporter.getFinishedSpans().find((s) => s.spanContext().spanId === parentSpanId);
    expect(finishedSpan?.status.code).not.toBe(SpanStatusCode.ERROR);
  } finally {
    await telemetry.shutdown();
    logs.disable();
    trace.disable();
    metrics.disable();
    propagation.disable();
    context.disable();
  }
});

it('swallows a late rejection when aborted synchronously before deadline attaches', async () => {
  const client = runtime();
  const controller = new AbortController();
  const running = withCopilotRuntime('fixture', async () => client, () => {
    controller.abort(new DOMException('Cancelled in reader', 'AbortError'));
    return Promise.reject(new Error('ignored after abort'));
  }, 10_000, 10_000, controller.signal);
  await expect(running).rejects.toMatchObject({ name: 'AbortError' });
  expect(client.forceStop).toHaveBeenCalledOnce();
});

it('races promises with optional and already-aborted AbortSignals', async () => {
  await expect(raceWithAbort(Promise.resolve('plain'))).resolves.toBe('plain');
  const active = new AbortController();
  await expect(raceWithAbort(Promise.resolve('ok'), active.signal)).resolves.toBe('ok');
  const aborted = new AbortController();
  aborted.abort(new DOMException('Already aborted', 'AbortError'));
  await expect(raceWithAbort(new Promise(() => {}), aborted.signal)).rejects.toMatchObject({ name: 'AbortError' });
});
