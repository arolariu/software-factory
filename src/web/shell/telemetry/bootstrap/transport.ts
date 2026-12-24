import type {
  BrowserIngestRecord,
  TelemetryConfigResponse,
} from '../../../../shared/core/telemetry-schemas.js';
import {
  DEFAULT_BACKOFF_BASE_MS,
  DEFAULT_CONFIG_URL,
  DEFAULT_CSRF_TIMEOUT_MS,
  DEFAULT_CSRF_URL,
  DEFAULT_FLUSH_INTERVAL_MS,
  DEFAULT_INGEST_PATH,
  DEFAULT_INGEST_TIMEOUT_MS,
  DEFAULT_MAX_BATCH,
  DEFAULT_MAX_QUEUE,
  MAX_BACKOFF_MS,
  MAX_BODY_BYTES,
  MAX_INGEST_BATCH_RECORDS,
} from '../constants.js';
import type { BrowserIngestRecordSink, DynamicRatioSampler } from './instrumentation.js';

/** Runtime configuration overrides accepted by `initBrowserTelemetry`. */
export interface BrowserTelemetryOptions {
  /** Override URL for fetching `TelemetryConfigResponse` (defaults to `'/api/telemetry/config'`). */
  configUrl?: string | undefined;
  /** Override URL for fetching CSRF tokens prior to ingest POSTs (defaults to `'/api/auth/csrf'`). */
  csrfUrl?: string | undefined;
  /** Timeout in milliseconds for telemetry-initiated CSRF token fetches. */
  csrfTimeoutMs?: number | undefined;
  /** Timeout in milliseconds for `/api/telemetry/ingest` POST requests. */
  ingestTimeoutMs?: number | undefined;
  /** Periodic batch flush interval override in milliseconds. */
  flushIntervalMs?: number | undefined;
  /** Maximum telemetry records packed into a single ingest batch (`1..50`). */
  maxBatch?: number | undefined;
  /** Maximum buffered telemetry records retained in memory before dropping the oldest entries. */
  maxQueue?: number | undefined;
  /** Initial retry backoff delay in milliseconds after transient ingest failures. */
  backoffBaseMs?: number | undefined;
  /** Custom `fetch` implementation used for config, CSRF, and ingest requests in tests. */
  fetchFn?: typeof fetch | undefined;
}

type BatcherState = 'buffering' | 'enabled' | 'disabled';
type PauseReason = 'none' | 'auth' | 'rate_limit' | 'server_error';

/**
 * Bounded browser telemetry queue, CSRF token serializer, and backoff-aware `/api/telemetry/ingest` transport.
 */
export class BrowserIngestBatcher implements BrowserIngestRecordSink {
  readonly #configUrl: string;
  readonly #csrfUrl: string;
  readonly #csrfPath: string;
  readonly #maxBatch: number;
  readonly #maxQueue: number;
  readonly #backoffBaseMs: number;
  readonly #csrfTimeoutMs: number;
  readonly #ingestTimeoutMs: number;
  readonly #fetchFn: () => typeof fetch;
  readonly #flushIntervalOverride: number | undefined;
  readonly #sampler: DynamicRatioSampler;
  readonly #onEnabled: (() => void) | undefined;

  #state: BatcherState = 'buffering';
  #ingestPath = DEFAULT_INGEST_PATH;
  #flushIntervalMs = DEFAULT_FLUSH_INTERVAL_MS;
  #queue: BrowserIngestRecord[] = [];
  #cachedCsrfToken: string | null = null;
  #csrfTail: Promise<void> = Promise.resolve();
  #timer: ReturnType<typeof setInterval> | null = null;
  #inFlight: Promise<void> | null = null;
  #backoffMs = 0;
  #pausedUntil = 0;
  #pauseReason: PauseReason = 'none';
  #closed = false;

  constructor(
    options: BrowserTelemetryOptions,
    sampler: DynamicRatioSampler,
    onEnabled?: () => void,
  ) {
    this.#configUrl = options.configUrl ?? DEFAULT_CONFIG_URL;
    this.#csrfUrl = options.csrfUrl ?? DEFAULT_CSRF_URL;
    this.#csrfPath = new URL(this.#csrfUrl, location.href).pathname;
    this.#maxBatch = Math.min(MAX_INGEST_BATCH_RECORDS, Math.max(1, options.maxBatch ?? DEFAULT_MAX_BATCH));
    this.#maxQueue = Math.max(this.#maxBatch, options.maxQueue ?? DEFAULT_MAX_QUEUE);
    this.#backoffBaseMs = Math.max(100, options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS);
    this.#csrfTimeoutMs = Math.max(1, options.csrfTimeoutMs ?? DEFAULT_CSRF_TIMEOUT_MS);
    this.#ingestTimeoutMs = Math.max(1, options.ingestTimeoutMs ?? DEFAULT_INGEST_TIMEOUT_MS);
    this.#flushIntervalOverride = options.flushIntervalMs;
    this.#fetchFn = () => options.fetchFn ?? globalThis.fetch;
    this.#sampler = sampler;
    this.#onEnabled = onEnabled;
  }

  /** Whether the batcher is open and has not been disabled by configuration or shutdown. */
  get enabled(): boolean {
    return !this.#closed && this.#state !== 'disabled';
  }

  /** Whether `/api/telemetry/config` has finished resolving. */
  get configResolved(): boolean {
    return this.#state !== 'buffering';
  }

  /** Pathname of the configured CSRF endpoint used to serialize session-initializing GETs. */
  get csrfPath(): string {
    return this.#csrfPath;
  }

  /** Loads `/api/telemetry/config`, configures trace sampling, and starts periodic flushing when enabled. */
  async loadConfig(): Promise<void> {
    try {
      const response = await this.#fetchFn()(this.#configUrl, { cache: 'no-store' });
      if (!response.ok) {
        this.#disable();
        return;
      }
      const config = (await response.json()) as TelemetryConfigResponse;
      if (this.#closed || !config || config.enabled !== true) {
        this.#disable();
        return;
      }
      this.#sampler.setRatio(config.samplingRatio);
      this.#ingestPath = config.ingestPath;
      this.#flushIntervalMs = this.#flushIntervalOverride ?? config.flushIntervalMs;
      this.#state = 'enabled';
      this.#onEnabled?.();
      this.#startTimer();
    } catch {
      this.#disable();
    }
  }

  /** Appends a record to the bounded ring queue and triggers an eager flush when `maxBatch` is reached. */
  enqueue(record: BrowserIngestRecord): void {
    if (this.#closed || this.#state === 'disabled') return;
    this.#queue.push(record);
    this.#trimQueue();
    if (this.#state === 'enabled' && this.#queue.length >= this.#maxBatch && Date.now() >= this.#pausedUntil) {
      void this.flush();
    }
  }

  /** Clears `401` auth backoff once a same-origin API call confirms an authenticated session. */
  notifyAuthReady(): void {
    if (this.#state !== 'enabled' || this.#pauseReason !== 'auth') return;
    this.#backoffMs = 0;
    this.#pausedUntil = 0;
    this.#pauseReason = 'none';
  }

  /** Runs a session-establishing request inside the shared FIFO lock so concurrent pre-sessions cannot race. */
  async runSerializedSessionFetch(
    doFetch: () => Promise<Response>,
    signal?: AbortSignal | null,
  ): Promise<Response> {
    const release = await this.#waitForCsrfTurn(signal);
    try {
      return await doFetch();
    } finally {
      release();
    }
  }

  /** Runs a UI `/api/auth/csrf` fetch inside the FIFO lock and passively caches the returned CSRF token. */
  async runSerializedCsrfFetch(
    doFetch: () => Promise<Response>,
    signal?: AbortSignal | null,
  ): Promise<Response> {
    return this.runSerializedSessionFetch(async () => {
      const response = await doFetch();
      if (response.ok && this.enabled) {
        const data = (await response.clone().json().catch(() => undefined)) as { csrfToken?: unknown } | undefined;
        if (typeof data?.csrfToken === 'string' && data.csrfToken.length > 0) {
          this.#cachedCsrfToken = data.csrfToken;
        }
      }
      return response;
    }, signal);
  }

  /** Flushes one batch of queued telemetry records (or fires a best-effort `keepalive` POST on `pagehide`). */
  async flush(options?: { keepalive?: boolean }): Promise<void> {
    if (this.#closed || this.#state !== 'enabled' || this.#queue.length === 0) return;
    if (options?.keepalive) {
      this.#flushKeepalive();
      return;
    }
    if (Date.now() < this.#pausedUntil) return;
    if (this.#inFlight) return this.#inFlight;
    this.#inFlight = this.#flushOneBatch().finally(() => {
      this.#inFlight = null;
    });
    return this.#inFlight;
  }

  /** Permanently stops periodic timers and discards buffered records and cached CSRF state. */
  async shutdown(): Promise<void> {
    this.#closed = true;
    this.#stopTimer();
    this.#state = 'disabled';
    this.#queue = [];
    this.#cachedCsrfToken = null;
    this.#backoffMs = 0;
    this.#pausedUntil = 0;
    this.#pauseReason = 'none';
  }

  #disable(): void {
    this.#stopTimer();
    this.#state = 'disabled';
    this.#queue = [];
    this.#cachedCsrfToken = null;
    this.#backoffMs = 0;
    this.#pausedUntil = 0;
    this.#pauseReason = 'none';
  }

  #startTimer(): void {
    this.#stopTimer();
    this.#timer = setInterval(() => {
      void this.flush();
    }, this.#flushIntervalMs);
  }

  #stopTimer(): void {
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  #trimQueue(): void {
    if (this.#queue.length > this.#maxQueue) {
      this.#queue.splice(0, this.#queue.length - this.#maxQueue);
    }
  }

  #requeueFront(batch: BrowserIngestRecord[]): void {
    this.#queue = [...batch, ...this.#queue];
    this.#trimQueue();
  }

  #takeBatch(): { batch: BrowserIngestRecord[]; body: string } | null {
    const batch: BrowserIngestRecord[] = [];
    let body = '{"records":[]}';
    while (this.#queue.length > 0 && batch.length < this.#maxBatch) {
      const candidate = this.#queue[0]!;
      const nextBody = JSON.stringify({ records: [...batch, candidate] });
      if (nextBody.length > MAX_BODY_BYTES) {
        if (batch.length === 0) {
          this.#queue.shift();
          continue;
        }
        break;
      }
      this.#queue.shift();
      batch.push(candidate);
      body = nextBody;
    }
    return batch.length > 0 ? { batch, body } : null;
  }

  #applyBackoff(reason: Exclude<PauseReason, 'none'>, retryAfterSeconds?: number): void {
    this.#pauseReason = reason;
    if (retryAfterSeconds !== undefined && retryAfterSeconds > 0) {
      this.#backoffMs = Math.min(retryAfterSeconds * 1_000, MAX_BACKOFF_MS);
    } else {
      this.#backoffMs = this.#backoffMs === 0
        ? this.#backoffBaseMs
        : Math.min(this.#backoffMs * 2, MAX_BACKOFF_MS);
    }
    this.#pausedUntil = Date.now() + this.#backoffMs;
  }

  async #waitForCsrfTurn(signal?: AbortSignal | null): Promise<() => void> {
    signal?.throwIfAborted();
    const previous = this.#csrfTail;
    let release!: () => void;
    this.#csrfTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    if (!signal) {
      await previous;
      return release;
    }
    try {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        void previous.then(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        });
      });
      return release;
    } catch (error) {
      void previous.finally(() => release());
      throw error;
    }
  }

  #raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
      return Promise.reject(signal.reason);
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      void promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (err: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  async #refreshCsrfToken(): Promise<string | null> {
    const release = await this.#waitForCsrfTurn();
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      if (!this.enabled) return null;
      if (this.#cachedCsrfToken) return this.#cachedCsrfToken;
      const controller = new AbortController();
      timer = setTimeout(() => {
        controller.abort(new DOMException('CSRF fetch timed out', 'AbortError'));
      }, this.#csrfTimeoutMs);
      const response = await this.#raceWithSignal(
        this.#fetchFn()(this.#csrfUrl, { cache: 'no-store', signal: controller.signal }),
        controller.signal,
      );
      if (!response.ok) return null;
      const data = (await this.#raceWithSignal(response.json(), controller.signal)) as { csrfToken?: unknown };
      if (typeof data.csrfToken === 'string' && data.csrfToken.length > 0) {
        this.#cachedCsrfToken = data.csrfToken;
        return this.#cachedCsrfToken;
      }
      return null;
    } catch {
      return null;
    } finally {
      if (timer !== null) clearTimeout(timer);
      release();
    }
  }

  #flushKeepalive(): void {
    if (!this.#cachedCsrfToken) return;
    const taken = this.#takeBatch();
    if (!taken) return;
    void Promise.resolve(this.#fetchFn()(this.#ingestPath, {
      method: 'POST',
      keepalive: true,
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': this.#cachedCsrfToken,
      },
      body: taken.body,
    })).catch(() => {});
  }

  async #postBatch(body: string, csrfToken: string, signal?: AbortSignal): Promise<Response> {
    return this.#fetchFn()(this.#ingestPath, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrfToken,
      },
      body,
      ...(signal ? { signal } : {}),
    });
  }

  async #withIngestTimeout<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new DOMException('Telemetry ingest timed out', 'AbortError'));
    }, this.#ingestTimeoutMs);
    try {
      return await this.#raceWithSignal(fn(controller.signal), controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  async #flushOneBatch(): Promise<void> {
    const token = this.#cachedCsrfToken ?? (await this.#refreshCsrfToken());
    if (!token) {
      this.#applyBackoff('auth');
      return;
    }
    const taken = this.#takeBatch();
    if (!taken) return;

    try {
      const initial = await this.#withIngestTimeout(async (signal) => {
        const res = await this.#raceWithSignal(
          this.#postBatch(taken.body, token, signal),
          signal,
        );
        if (res.status === 403) {
          let problem: { code?: unknown } | undefined;
          try {
            problem = (await this.#raceWithSignal(res.json(), signal)) as { code?: unknown } | undefined;
          } catch (err) {
            if (signal.aborted) throw err;
            problem = undefined;
          }
          return { response: res, csrfInvalid: problem?.code === 'CSRF_INVALID' };
        }
        return { response: res, csrfInvalid: false };
      });

      let response = initial.response;
      if (initial.csrfInvalid) {
        this.#cachedCsrfToken = null;
        const freshToken = await this.#refreshCsrfToken();
        if (freshToken) {
          response = await this.#withIngestTimeout((signal) =>
            this.#postBatch(taken.body, freshToken, signal),
          );
        } else {
          this.#requeueFront(taken.batch);
          this.#applyBackoff('auth');
          return;
        }
      }

      if (response.ok) {
        this.#backoffMs = 0;
        this.#pausedUntil = 0;
        this.#pauseReason = 'none';
        return;
      }

      if (response.status === 401) {
        this.#cachedCsrfToken = null;
        this.#requeueFront(taken.batch);
        this.#applyBackoff('auth');
        return;
      }

      if (response.status === 429) {
        const retryAfter = Number(response.headers.get('Retry-After'));
        this.#requeueFront(taken.batch);
        this.#applyBackoff('rate_limit', Number.isFinite(retryAfter) ? retryAfter : undefined);
        return;
      }

      if (response.status >= 500) {
        this.#requeueFront(taken.batch);
        this.#applyBackoff('server_error');
      }
      // Other 4xx errors drop the invalid batch rather than looping forever.
    } catch {
      this.#requeueFront(taken.batch);
      this.#applyBackoff('server_error');
    }
  }
}
