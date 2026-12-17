import * as fs from 'node:fs';
import { logs } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { afterEach, expect, it, vi } from 'vitest';
import { authorizeCopilotCheck, inspectCopilotAccess, inspectWithSdk, runCopilotAccessCheck } from './copilot-access.js';
import { createSdk, withCopilotRuntime } from '../../core/copilot/runtime.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, mkdtempDisposableSync: vi.fn((...args: Parameters<typeof actual.mkdtempDisposableSync>) => actual.mkdtempDisposableSync(...args)) };
});

const runtime = {
  start: vi.fn(async () => {}),
  getAuthStatus: vi.fn(),
  listModels: vi.fn(),
  forceStop: vi.fn(async () => {}),
};
const create = vi.fn(async (_options: { env: NodeJS.ProcessEnv }) => runtime);

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('reports only authentication and model policy evidence, not a personal license', async () => {
  const client = {
    getAuthStatus: vi.fn(async () => ({ isAuthenticated: true, authType: 'token', login: 'fixture', statusMessage: 'private' })),
    listModels: vi.fn(async () => [
      { policy: { state: 'enabled' } }, { policy: { state: 'disabled' } }, { policy: { state: 'unconfigured' } }, {},
    ]),
  };
  expect(await inspectCopilotAccess(client)).toEqual({
    state: 'authenticated', login: 'fixture', models: 4, disabledByPolicy: 1,
  });
});

it.each([
  { isAuthenticated: false, authType: 'token' },
  { isAuthenticated: true, authType: 'oauth' },
])('never lists models with missing authentication or a fallback identity (%j)', async (status) => {
  const listModels = vi.fn(async () => []);
  expect(await inspectCopilotAccess({ getAuthStatus: async () => status, listModels })).toEqual({ state: 'unverified' });
  expect(listModels).not.toHaveBeenCalled();
});

it('polls no sooner than GitHub allows and returns an explicit device grant only', async () => {
  const approval = vi.fn();
  const wait = vi.fn(async (_ms: number) => {});
  const tokens = { accessToken: 'ghu_fixture', refreshToken: null, expiresAt: 10000 };
  const device = {
    start: async () => ({ deviceCode: 'private-device', userCode: 'ABCD-EFGH', expiresAt: 10000, intervalMs: 100 }),
    poll: vi.fn().mockResolvedValueOnce({ kind: 'slow_down' }).mockResolvedValueOnce({ kind: 'pending' })
      .mockResolvedValueOnce({ kind: 'authorized', tokens }),
  };
  expect(await authorizeCopilotCheck('fixture-client', device, approval, wait, () => 0)).toBe(tokens.accessToken);
  expect(approval).toHaveBeenCalledExactlyOnceWith('ABCD-EFGH');
  expect(wait.mock.calls).toEqual([[100], [5100], [5100]]);
  expect(device.poll).toHaveBeenLastCalledWith('fixture-client', 'private-device');
});

it.each(['denied', 'expired'] as const)('does not proceed to Copilot when GitHub device approval is %s', async (kind) => {
  const device = {
    start: async () => ({ deviceCode: 'private-device', userCode: 'ABCD-EFGH', expiresAt: 1000, intervalMs: 100 }),
    poll: async () => ({ kind }),
  };
  await expect(authorizeCopilotCheck('fixture-client', device, () => {}, async () => {}, () => 0)).rejects.toThrow();
});

it('does not poll GitHub once the device grant has expired', async () => {
  const poll = vi.fn();
  const device = { start: async () => ({ deviceCode: 'private-device', userCode: 'ABCD-EFGH', expiresAt: 50, intervalMs: 100 }), poll };
  await expect(authorizeCopilotCheck('fixture-client', device, () => {}, async () => {}, () => 0)).rejects.toThrow('expired');
  expect(poll).not.toHaveBeenCalled();
});

it('does not poll if a wait ran past the deadline', async () => {
  let now = 0;
  const poll = vi.fn();
  const device = { start: async () => ({ deviceCode: 'private-device', userCode: 'ABCD-EFGH', expiresAt: 150, intervalMs: 100 }), poll };
  await expect(authorizeCopilotCheck('factory', device, () => {}, async () => { now = 150; }, () => now)).rejects.toThrow('expired');
  expect(poll).not.toHaveBeenCalled();
});

it.each([[undefined, true], ['fixture', false], ['not an ID', true]] as const)('requires a terminal and a public Client ID (%s, %s)', async (id, terminal) => {
  const authorize = vi.fn();
  expect(await runCopilotAccessCheck(id, terminal, vi.fn(), vi.fn(), authorize)).toBe(2);
  expect(authorize).not.toHaveBeenCalled();
});

it('uses only the fresh token and discloses no credentials in the report', async () => {
  runtime.getAuthStatus.mockResolvedValueOnce({ isAuthenticated: true, authType: 'token' });
  runtime.listModels.mockResolvedValueOnce([{ policy: { state: 'enabled' } }]);
  const output = vi.fn();
  const error = vi.fn();
  const status = await runCopilotAccessCheck('fixture-client', true, output, error, async (_id, show) => {
    show('ABCD-EFGH');
    return 'ghu_fixture';
  }, (token) => inspectWithSdk(token, create));
  expect(status).toBe(0);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ gitHubToken: 'ghu_fixture', useLoggedInUser: false }));
  expect(create.mock.calls[0]?.[0].env).not.toHaveProperty('GH_TOKEN');
  expect(runtime.start).toHaveBeenCalledBefore(runtime.getAuthStatus);
  expect(runtime.forceStop).toHaveBeenCalledOnce();
  expect(output.mock.calls).toEqual([
    ['Open https://github.com/login/device and enter ABCD-EFGH.'],
    ['{"state":"authenticated","login":null,"models":1,"disabledByPolicy":0}'],
  ]);
  expect(error).not.toHaveBeenCalled();
});

it.each([
  { state: 'unverified' },
  { state: 'authenticated', login: 'fixture', models: 0, disabledByPolicy: 0 },
  { state: 'authenticated', login: 'fixture', models: 2, disabledByPolicy: 2 },
] as const)('does not report verification for inconclusive evidence (%j)', async (result) => {
  expect(await runCopilotAccessCheck('fixture-client', true, vi.fn(), vi.fn(), async () => 'ghu_fixture', async () => result)).toBe(1);
});

it('accepts a legacy dotted GitHub App Client ID', async () => {
  const authorize = vi.fn(async () => 'ghu_fixture');
  const inspect = async () => ({ state: 'authenticated', login: 'fixture', models: 2, disabledByPolicy: 1 } as const);
  expect(await runCopilotAccessCheck('Iv1.0123456789abcdef', true, vi.fn(), vi.fn(), authorize, inspect)).toBe(0);
  expect(authorize).toHaveBeenCalledWith('Iv1.0123456789abcdef', expect.any(Function));
});

it('times out and stops a stuck Copilot runtime without printing raw provider errors', async () => {
  vi.useFakeTimers();
  runtime.getAuthStatus.mockReturnValueOnce(new Promise(() => {}));
  const report = vi.fn();
  const running = runCopilotAccessCheck('fixture-client', true, vi.fn(), report, async () => 'ghu_fixture',
    (token) => inspectWithSdk(token, create));
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await running).toBe(1);
  expect(runtime.forceStop).toHaveBeenCalledOnce();
  expect(report).toHaveBeenCalledWith(expect.stringContaining('not verified'));
});

it('does not expose upstream error details when device authorization fails', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('private upstream detail', { status: 502 })));
  const output = vi.fn();
  const report = vi.fn();
  expect(await runCopilotAccessCheck('fixture-client', true, output, report)).toBe(1);
  expect(output).not.toHaveBeenCalled();
  expect(report.mock.calls.flat().join(' ')).not.toContain('private');
  expect(create).not.toHaveBeenCalled();
});

it('does not invoke the reader after late startup, and cannot discard a successful receipt on cleanup failure', async () => {
  vi.useFakeTimers();
  const pending = Promise.withResolvers<void>();
  const read = vi.fn(async () => 'confirmed');
  runtime.start.mockReturnValueOnce(pending.promise);
  const first = expect(withCopilotRuntime('ghu_fixture', create, read, 10)).rejects.toThrow('timed out');
  await vi.advanceTimersByTimeAsync(10);
  await first;
  pending.resolve();
  await vi.advanceTimersByTimeAsync(1);
  expect(read).not.toHaveBeenCalled();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    runtime.forceStop.mockRejectedValueOnce(new Error('private cleanup detail'));
    await expect(withCopilotRuntime('ghu_fixture', create, read)).resolves.toBe('confirmed');
    expect(warn.mock.calls.flat().join(' ')).not.toContain('private');
  } finally { warn.mockRestore(); }
});

it('force-stops a runtime factory that resolves after the absolute deadline', async () => {
  vi.useFakeTimers();
  const pending = Promise.withResolvers<typeof runtime>();
  const delayedCreate = vi.fn(async () => pending.promise);
  const read = vi.fn(async () => 'not-read');
  const running = withCopilotRuntime('ghu_fixture', delayedCreate, read, 10, 10, true);
  const failure = expect(running).rejects.toThrow('timed out');
  await vi.advanceTimersByTimeAsync(10);
  await failure;
  pending.resolve(runtime);
  await vi.advanceTimersByTimeAsync(1);
  expect(runtime.forceStop).toHaveBeenCalledOnce();
  expect(runtime.start).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it('force-stops a runtime factory that resolves after cancellation', async () => {
  const pending = Promise.withResolvers<typeof runtime>();
  const delayedCreate = vi.fn(async () => pending.promise);
  const read = vi.fn(async () => 'not-read');
  const controller = new AbortController();
  const running = withCopilotRuntime('ghu_fixture', delayedCreate, read, 10_000, 10_000, controller.signal);
  const failure = expect(running).rejects.toMatchObject({ name: 'AbortError' });
  controller.abort();
  await failure;
  pending.resolve(runtime);
  await vi.waitFor(() => expect(runtime.forceStop).toHaveBeenCalledOnce());
  expect(runtime.start).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it('does not create a runtime for an already cancelled request', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(withCopilotRuntime('ghu_fixture', create, vi.fn(), 10_000, 10_000, controller.signal))
    .rejects.toMatchObject({ name: 'AbortError' });
  expect(create).not.toHaveBeenCalled();
});

it('handles a signal aborted synchronously during runtime startup without unhandled rejections', async () => {
  const controller = new AbortController();
  const read = vi.fn(async () => 'unused');
  runtime.start.mockImplementationOnce(() => {
    controller.abort(new DOMException('Aborted during start', 'AbortError'));
    return Promise.reject(new Error('late startup failure'));
  });
  await expect(withCopilotRuntime('ghu_fixture', create, read, 10_000, 10_000, controller.signal))
    .rejects.toMatchObject({ name: 'AbortError' });
  expect(read).not.toHaveBeenCalled();
  expect(runtime.forceStop).toHaveBeenCalledOnce();
});

it('does not start a runtime factory that wins the timer race at the absolute deadline', async () => {
  vi.useFakeTimers();
  const delayedCreate = vi.fn(async () => {
    await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
    return runtime;
  });
  const read = vi.fn(async () => 'not-read');
  const running = withCopilotRuntime('ghu_fixture', delayedCreate, read, 10, 10, true);
  const failure = expect(running).rejects.toThrow('timed out');
  await vi.advanceTimersByTimeAsync(10);
  await failure;
  expect(runtime.forceStop).toHaveBeenCalledOnce();
  expect(runtime.start).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it('rejects a final reader that resolves at the absolute deadline', async () => {
  vi.useFakeTimers();
  const read = vi.fn(async () => {
    await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
    return 'too-late';
  });
  const running = withCopilotRuntime('ghu_fixture', create, read, 10, 10, true);
  const failure = expect(running).rejects.toThrow('timed out');
  await vi.advanceTimersByTimeAsync(10);
  await failure;
  expect(runtime.forceStop).toHaveBeenCalledOnce();
});

it('does not charge startup time against the dispatch budget', async () => {
  vi.useFakeTimers();
  runtime.start.mockImplementationOnce(() => new Promise((resolve) => setTimeout(resolve, 9)));
  const result = expect(withCopilotRuntime('ghu_fixture', create,
    () => new Promise<string>((resolve) => setTimeout(() => resolve('confirmed'), 9)), 10)).resolves.toBe('confirmed');
  await vi.advanceTimersByTimeAsync(18);
  await result;
});

it('warns without failing when temporary directory removal throws', async () => {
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
  const exporter = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));
  try {
    await expect(withCopilotRuntime('ghu_fixture', create, async () => 'done')).resolves.toBe('done');
    expect(exporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
      severityText: 'WARN',
      body: 'COPILOT_RUNTIME_DIRECTORY_CLEANUP_FAILED',
      attributes: expect.objectContaining({ 'reason.code': 'COPILOT_RUNTIME_DIRECTORY_CLEANUP_FAILED' }),
    }));
  } finally { logs.disable(); }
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
