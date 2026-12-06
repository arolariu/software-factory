import { expect, it, vi } from 'vitest';
import { withCopilotRuntime, type Runtime } from './copilot-runtime.js';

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
