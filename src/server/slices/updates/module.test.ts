import { Value } from 'typebox/value';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RELEASE_URL_BASE, UPDATE_MANIFEST_URL } from '../../../shared/slices/updates/constants.js';
import { UpdateSchema } from '../../../shared/slices/updates/schemas.js';
import * as logger from '../../core/telemetry/logger.js';
import { CHECK_INTERVAL_MS, FIRST_CHECK_DELAY_MS, MAX_MANIFEST_BYTES } from './constants.js';
import { createUpdatesModule, updateKind, type UpdatesDeps } from './module.js';

const START = Date.UTC(2026, 11, 25, 12);
let clock = START;

const manifest = (version: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ version, notes: 'x', platforms: {}, ...extra });

/** A reply the way `fetch` makes one: the final address is on it. */
function reply(body: BodyInit | null, init: { status?: number; url?: string } = {}): Response {
  const response = new Response(body, { status: init.status ?? 200 });
  Object.defineProperty(response, 'url', { value: init.url ?? UPDATE_MANIFEST_URL });
  return response;
}

/** A body that never ends, so only the limit stops the read. */
function endless() {
  const cancelled = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    pull: (controller) => controller.enqueue(new Uint8Array(65_536)),
    cancel: cancelled,
  });
  return { stream, cancelled };
}

const answering = (version: string, extra: Record<string, unknown> = {}) =>
  vi.fn<typeof fetch>(async () => reply(manifest(version, extra)));

function make(overrides: Partial<UpdatesDeps> = {}) {
  return createUpdatesModule({
    kind: 'desktop',
    version: '0.3.1',
    fetch: answering('0.4.0'),
    now: () => clock,
    ...overrides,
  });
}

beforeEach(() => {
  clock = START;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('updateKind', () => {
  it('tells how each way of running the product is updated', () => {
    expect(updateKind({ desktop: true })).toBe('desktop');
    expect(updateKind({ container: true })).toBe('container');
    expect(updateKind({})).toBe('web');
    expect(updateKind({ container: false, desktop: false })).toBe('web');
  });
});

describe('what the owner is told', () => {
  it('asks with the global fetch unless it is given another', async () => {
    const fetcher = answering('0.4.0');
    vi.stubGlobal('fetch', fetcher);

    await createUpdatesModule({ kind: 'desktop', version: '0.3.1', now: () => clock }).checkNow();

    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('says nothing before the first check', () => {
    expect(make().read()).toEqual({
      kind: 'desktop', current: '0.3.1', latest: null, available: false, releaseUrl: null, command: null, checkedAt: null,
    });
    expect(make().offered()).toBeNull();
  });

  it('check offers 0.4.0 to 0.3.1', async () => {
    const fetcher = answering('0.4.0');
    const updates = make({ fetch: fetcher });

    const update = await updates.checkNow();

    expect(update).toEqual({
      kind: 'desktop',
      current: '0.3.1',
      latest: '0.4.0',
      available: true,
      releaseUrl: `${RELEASE_URL_BASE}v0.4.0`,
      command: null,
      checkedAt: new Date(START).toISOString(),
    });
    expect(RELEASE_URL_BASE + 'v0.4.0').toBe('https://github.com/arolariu/software-factory/releases/tag/v0.4.0');
    expect(Value.Check(UpdateSchema, update)).toBe(true);
    expect(updates.read()).toEqual(update);
    expect(updates.offered()).toBe('0.4.0');
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe(UPDATE_MANIFEST_URL);
    expect(init?.headers).toEqual({ Accept: 'application/json' });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('ignores a url and notes in the file', async () => {
    const updates = make({ fetch: answering('0.4.0', { url: 'https://evil.test/app', notes: 'notes-canary' }) });

    const text = JSON.stringify(await updates.checkNow());

    expect(text).not.toContain('evil.test');
    expect(text).not.toContain('notes-canary');
  });

  it.each([
    ['an equal version', '0.3.1', '0.3.1'],
    ['an older version', '0.3.0', '0.3.1'],
    ['a version that is behind a development build', '0.4.0', '0.5.0'],
  ])('says nothing for %s', async (_name, offered, running) => {
    const updates = make({ kind: 'web', version: running, fetch: answering(offered) });

    const update = await updates.checkNow();

    expect(update).toMatchObject({ available: false, releaseUrl: null, command: null });
    expect(updates.offered()).toBeNull();
  });

  it('shows the command for a web checkout and not for the others', async () => {
    expect((await make({ kind: 'web' }).checkNow()).command).toBe('bash scripts/update.sh v0.4.0');
    expect((await make({ kind: 'desktop' }).checkNow()).command).toBeNull();
    expect((await make({ kind: 'container' }).checkNow()).command).toBeNull();
  });
});

describe('when GitHub does not answer well', () => {
  const failures: ReadonlyArray<readonly [string, () => Promise<Response>, string]> = [
    ['a network error', () => Promise.reject(new TypeError('fetch failed')), 'NETWORK'],
    ['a timeout', () => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError')), 'NETWORK'],
    ['status 500', async () => reply('{}', { status: 500 }), 'STATUS'],
    ['an address that is not HTTPS', async () => reply(manifest('0.4.0'), { url: 'http://updates.example/latest.json' }), 'INSECURE'],
    ['a body that never ends', async () => reply(endless().stream), 'TOO_LARGE'],
    ['text that is not JSON', async () => reply('not json'), 'INVALID'],
    ['a version that is not x.y.z', async () => reply(manifest('0.4')), 'INVALID'],
    ['no body', async () => reply(null), 'INVALID'],
    [
      'a body that breaks off',
      async () => reply(new ReadableStream({ start: (controller) => controller.error(new Error('reset')) })),
      'NETWORK',
    ],
  ];

  it.each(failures)('a failed check changes nothing: %s', async (_name, answer, code) => {
    const log = vi.spyOn(logger, 'logEvent').mockImplementation(() => undefined);
    const fetcher = vi.fn<typeof fetch>(answer);
    const updates = make({ fetch: fetcher });
    const before = updates.read();
    expect(before.latest).toBeNull();

    expect(await updates.checkNow()).toEqual(before);

    expect(updates.read()).toEqual(before);
    expect(updates.offered()).toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]!.slice(0, 3)).toEqual(['warn', 'UPDATE_CHECK_FAILED', { 'reason.code': code }]);
    await updates.checkNow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('keeps the last good answer when a later check fails', async () => {
    vi.spyOn(logger, 'logEvent').mockImplementation(() => undefined);
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(reply(manifest('0.4.0')))
      .mockRejectedValueOnce(new TypeError('offline'));
    const updates = make({ fetch: fetcher });
    const good = await updates.checkNow();

    clock += 61_000;

    expect(await updates.checkNow()).toEqual(good);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(updates.offered()).toBe('0.4.0');
  });

  it('stops reading a body once it is over the limit', async () => {
    vi.spyOn(logger, 'logEvent').mockImplementation(() => undefined);
    const { stream, cancelled } = endless();

    await make({ fetch: vi.fn<typeof fetch>(async () => reply(stream)) }).checkNow();

    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(MAX_MANIFEST_BYTES).toBe(262_144);
  });
});

describe('how often it asks', () => {
  it('calls the network at most once a minute', async () => {
    const fetcher = answering('0.4.0');
    const updates = make({ fetch: fetcher });

    await Promise.all([updates.checkNow(), updates.checkNow()]);
    expect(fetcher).toHaveBeenCalledTimes(1);

    clock += 59_000;
    await updates.checkNow();
    expect(fetcher).toHaveBeenCalledTimes(1);

    clock += 2_000;
    await updates.checkNow();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('start schedules the first check shortly after and then daily; stop clears both', async () => {
    vi.useFakeTimers();
    const fetcher = answering('0.4.0');
    const updates = createUpdatesModule({ kind: 'web', version: '0.3.1', fetch: fetcher });

    updates.start();
    updates.start();
    expect(fetcher).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(updates.offered()).toBe('0.4.0');

    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
    expect(fetcher).toHaveBeenCalledTimes(2);

    updates.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2 * CHECK_INTERVAL_MS);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('does not schedule again when stopped during a check', async () => {
    vi.useFakeTimers();
    let release: (response: Response) => void = () => undefined;
    const fetcher = vi.fn<typeof fetch>(() => new Promise<Response>((resolve) => { release = resolve; }));
    const updates = createUpdatesModule({ kind: 'web', version: '0.3.1', fetch: fetcher });

    updates.start();
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS);
    updates.stop();
    release(reply(manifest('0.4.0')));
    await vi.advanceTimersByTimeAsync(0);

    expect(vi.getTimerCount()).toBe(0);
  });
});
