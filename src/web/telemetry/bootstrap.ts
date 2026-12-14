import {
  context,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  trace,
  type Attributes,
  type Context,
  type HrTime,
  type Link,
  type Span,
} from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  StackContextManager,
  TraceIdRatioBasedSampler,
  TracerProvider,
  type ReadableSpan,
  type Sampler,
  type SamplingResult,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace';
import type {
  BrowserIngestRecord,
  SafeErrorInfo,
  TelemetryConfigResponse,
} from '../../shared/api/telemetry-schemas.js';
import { routeTemplateOf } from '../shell/routes.js';

export const BROWSER_TRACER_NAME = 'software-factory-web';

const DEFAULT_CONFIG_URL = '/api/telemetry/config';
const DEFAULT_CSRF_URL = '/api/auth/csrf';
const DEFAULT_INGEST_PATH = '/api/telemetry/ingest';
const DEFAULT_FLUSH_INTERVAL_MS = 2_000;
const DEFAULT_MAX_BATCH = 20;
const DEFAULT_MAX_QUEUE = 200;
const DEFAULT_BACKOFF_BASE_MS = 5_000;
const DEFAULT_CSRF_TIMEOUT_MS = 5_000;
const DEFAULT_INGEST_TIMEOUT_MS = 10_000;
const MAX_BACKOFF_MS = 60_000;
const MAX_BODY_BYTES = 60_000;
const MAX_ATTR_STRING_LENGTH = 512;
const MAX_ERROR_FRAMES = 6;
const MAX_EVENTS = 64;

const SAFE_ERROR_TYPE_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;
const SAFE_ERROR_CODE_PATTERN = /^[A-Z0-9_:-]{1,64}$/;

const HARD_BLOCKED_KEY_SUBSTRINGS = [
  'token',
  'secret',
  'password',
  'passwd',
  'cookie',
  'authorization',
  'auth_header',
  'apikey',
  'api_key',
  'credential',
  'private_key',
  'prompt',
  'transcript',
  'body',
  'content',
  'message_text',
  'diff',
  'patch',
  'stdout',
  'stderr',
  'sql_params',
  'query_string',
  'url.query',
  'url.full',
  'http.url',
  'http.target',
  'user_input',
  'issue_body',
  'pr_body',
  'custom_instructions',
] as const;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /gh[pousr]_[A-Za-z0-9_]{10,}/,
  /github_pat_[A-Za-z0-9_]{10,}/,
  /\bBearer\s+\S+/i,
  /\bBasic\s+[A-Za-z0-9+/=]+/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s]*\?/,
  /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/\s@]+:[^/\s@]*@/,
];

const SPAN_KIND_TO_WIRE: Record<SpanKind, 'server' | 'client' | 'internal' | 'producer' | 'consumer'> = {
  [SpanKind.INTERNAL]: 'internal',
  [SpanKind.SERVER]: 'server',
  [SpanKind.CLIENT]: 'client',
  [SpanKind.PRODUCER]: 'producer',
  [SpanKind.CONSUMER]: 'consumer',
};

const SPAN_STATUS_TO_WIRE: Record<SpanStatusCode, 'ok' | 'error' | 'unset'> = {
  [SpanStatusCode.UNSET]: 'unset',
  [SpanStatusCode.OK]: 'ok',
  [SpanStatusCode.ERROR]: 'error',
};

export interface BrowserTelemetryOptions {
  configUrl?: string | undefined;
  csrfUrl?: string | undefined;
  csrfTimeoutMs?: number | undefined;
  ingestTimeoutMs?: number | undefined;
  flushIntervalMs?: number | undefined;
  maxBatch?: number | undefined;
  maxQueue?: number | undefined;
  backoffBaseMs?: number | undefined;
  fetchFn?: typeof fetch | undefined;
}

export interface BrowserMetricInput {
  name: string;
  kind: 'counter' | 'up_down_counter' | 'gauge' | 'histogram';
  unit?: string | undefined;
  attrs?: Record<string, string | number | boolean> | undefined;
  value?: number | undefined;
  count?: number | undefined;
  sum?: number | undefined;
  min?: number | undefined;
  max?: number | undefined;
}

export interface BrowserLogInput {
  level: 'debug' | 'info' | 'warn' | 'error';
  event: string;
  attrs?: Record<string, string | number | boolean> | undefined;
  error?: SafeErrorInfo | undefined;
  traceId?: string | undefined;
  spanId?: string | undefined;
}

export interface BrowserTelemetryHandle {
  readonly enabled: boolean;
  readonly configResolved: boolean;
  readonly csrfPath: string;
  readonly ready: Promise<void>;
  flush(options?: { keepalive?: boolean }): Promise<void>;
  recordMetric(input: BrowserMetricInput): void;
  recordLog(input: BrowserLogInput): void;
  notifyAuthReady(): void;
  runSerializedCsrfFetch(doFetch: () => Promise<Response>, signal?: AbortSignal | null): Promise<Response>;
  runSerializedSessionFetch(doFetch: () => Promise<Response>, signal?: AbortSignal | null): Promise<Response>;
  shutdown(): Promise<void>;
}

const spanSafeErrors = new WeakMap<object, SafeErrorInfo>();

export function setSpanSafeError(span: Span, error: SafeErrorInfo): void {
  spanSafeErrors.set(span as object, error);
}

export function getSpanSafeError(span: object): SafeErrorInfo | undefined {
  return spanSafeErrors.get(span);
}

function matchesSecretPattern(value: string): boolean {
  return SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value));
}

function isHardBlockedKey(key: string): boolean {
  const lower = key.toLowerCase();
  const normalized = lower.replaceAll('-', '_');
  return HARD_BLOCKED_KEY_SUBSTRINGS.some((blocked) => lower.includes(blocked) || normalized.includes(blocked));
}

export function sanitizeBrowserAttrs(
  attrs: Record<string, unknown>,
): Record<string, string | number | boolean> {
  const safe: Record<string, string | number | boolean> = {};
  for (const key of Object.keys(attrs)) {
    if (!key || key.length > 128 || isHardBlockedKey(key)) continue;
    const value: unknown = attrs[key];
    if (typeof value === 'string') {
      const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
      if (!cleaned) continue;
      safe[key] = matchesSecretPattern(value) || matchesSecretPattern(cleaned)
        ? '[REDACTED]'
        : cleaned.slice(0, MAX_ATTR_STRING_LENGTH);
    } else if (typeof value === 'boolean') {
      safe[key] = value;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      safe[key] = value;
    }
  }
  return safe;
}

function ownProperty(target: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}

function extractSafeType(error: object): string {
  const ctorName = typeof error.constructor === 'function' ? error.constructor.name : undefined;
  if (typeof ctorName === 'string' && ctorName !== 'Object' && ctorName !== 'Error' && SAFE_ERROR_TYPE_PATTERN.test(ctorName)) {
    return ctorName;
  }
  const ownName = ownProperty(error, 'name');
  if (typeof ownName === 'string' && SAFE_ERROR_TYPE_PATTERN.test(ownName)) {
    return ownName;
  }
  return 'Error';
}

function extractSafeCode(error: object, depth = 0, seen = new Set<object>()): string | undefined {
  if (depth > 4 || seen.has(error)) return undefined;
  seen.add(error);

  const rawCode = ownProperty(error, 'code');
  if (typeof rawCode === 'string' && SAFE_ERROR_CODE_PATTERN.test(rawCode) && !matchesSecretPattern(rawCode)) {
    return rawCode;
  }

  const rawStatus = ownProperty(error, 'status') ?? ownProperty(error, 'statusCode');
  if (typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599) {
    return `HTTP_${rawStatus}`;
  }

  const cause = ownProperty(error, 'cause');
  if (typeof cause === 'object' && cause !== null) {
    return extractSafeCode(cause, depth + 1, seen);
  }
  return undefined;
}

function normalizeBrowserFrame(rawLocation: string): string | undefined {
  const normalized = rawLocation.replaceAll('\\', '/').trim();
  if (!normalized || normalized.includes('node_modules/')) return undefined;

  const assetsMatch = /(?:^|\/)(assets\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+):(\d+)(?::(\d+))?/.exec(normalized);
  if (assetsMatch) {
    return assetsMatch[3]
      ? `${assetsMatch[1]}:${assetsMatch[2]}:${assetsMatch[3]}`
      : `${assetsMatch[1]}:${assetsMatch[2]}`;
  }

  const srcMatch = /(?:^|\/)((?:src|dist)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+):(\d+)(?::\d+)?/.exec(normalized);
  if (srcMatch) {
    return `${srcMatch[1]}:${srcMatch[2]}`;
  }
  return undefined;
}

function extractBrowserFrames(stack: unknown): string[] {
  if (typeof stack !== 'string') return [];
  const frames: string[] = [];
  for (const line of stack.split(/\r?\n/)) {
    if (frames.length >= MAX_ERROR_FRAMES) break;
    const match = /^\s*at\s+(?:.+?\((.+)\)|(.+))$/.exec(line);
    const location = match ? (match[1] ?? match[2]) : undefined;
    if (!location) continue;
    const frame = normalizeBrowserFrame(location);
    if (frame && frame.length <= 200 && !matchesSecretPattern(frame)) {
      frames.push(frame);
    }
  }
  return frames;
}

export function normalizeBrowserError(error: unknown, fallbackCode = 'UI_ERROR'): SafeErrorInfo {
  const safeFallback = SAFE_ERROR_CODE_PATTERN.test(fallbackCode) && !matchesSecretPattern(fallbackCode)
    ? fallbackCode
    : 'UI_ERROR';

  if (typeof error === 'string') {
    const code = SAFE_ERROR_CODE_PATTERN.test(error) && !matchesSecretPattern(error) ? error : safeFallback;
    return { type: 'Error', code };
  }

  if (typeof error === 'object' && error !== null) {
    const type = extractSafeType(error);
    const code = extractSafeCode(error) ?? safeFallback;
    const stack = error instanceof Error ? error.stack : ownProperty(error, 'stack');
    const frames = extractBrowserFrames(stack);
    return frames.length > 0 ? { type, code, frames } : { type, code };
  }

  return { type: 'Error', code: safeFallback };
}

function hrTimeToUnixNano(hrTime: HrTime): string {
  const seconds = BigInt(Math.max(0, Math.trunc(hrTime[0])));
  const nanos = BigInt(Math.max(0, Math.trunc(hrTime[1])));
  return (seconds * 1_000_000_000n + nanos).toString();
}

function hrTimeToIso(hrTime: HrTime): string {
  const ms = hrTime[0] * 1_000 + Math.floor(hrTime[1] / 1_000_000);
  return new Date(ms).toISOString();
}

function hrTimeToMs(hrTime: HrTime): number {
  const ms = hrTime[0] * 1_000 + hrTime[1] / 1_000_000;
  return ms > 0 ? Math.round(ms * 1_000) / 1_000 : 0;
}

function nowUnixNano(): { ts: string; timeUnixNano: string } {
  const ms = Date.now();
  return {
    ts: new Date(ms).toISOString(),
    timeUnixNano: (BigInt(ms) * 1_000_000n).toString(),
  };
}

function currentRouteTemplate(): string {
  return routeTemplateOf(new URL(location.href));
}

function msToHrTime(ms: number): HrTime {
  const seconds = Math.trunc(ms / 1_000);
  const nanos = Math.trunc((ms - seconds * 1_000) * 1_000_000);
  return [seconds, nanos];
}

function roundMs(value: number): number {
  return value > 0 ? Math.round(value * 1_000) / 1_000 : 0;
}

class DynamicRatioSampler implements Sampler {
  #delegate: Sampler = new AlwaysOffSampler();

  setRatio(ratio: number): void {
    if (!Number.isFinite(ratio) || ratio >= 1) {
      this.#delegate = new AlwaysOnSampler();
    } else if (ratio <= 0) {
      this.#delegate = new AlwaysOffSampler();
    } else {
      this.#delegate = new TraceIdRatioBasedSampler(ratio);
    }
  }

  shouldSample(
    ctx: Context,
    traceId: string,
    spanName: string,
    spanKind: SpanKind,
    attributes: Attributes,
    links: Link[],
  ): SamplingResult {
    return this.#delegate.shouldSample(ctx, traceId, spanName, spanKind, attributes, links);
  }

  toString(): string {
    return `DynamicRatioSampler{${this.#delegate.toString()}}`;
  }
}

type BatcherState = 'buffering' | 'enabled' | 'disabled';
type PauseReason = 'none' | 'auth' | 'rate_limit' | 'server_error';

class BrowserIngestBatcher {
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
    this.#maxBatch = Math.min(50, Math.max(1, options.maxBatch ?? DEFAULT_MAX_BATCH));
    this.#maxQueue = Math.max(this.#maxBatch, options.maxQueue ?? DEFAULT_MAX_QUEUE);
    this.#backoffBaseMs = Math.max(100, options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS);
    this.#csrfTimeoutMs = Math.max(1, options.csrfTimeoutMs ?? DEFAULT_CSRF_TIMEOUT_MS);
    this.#ingestTimeoutMs = Math.max(1, options.ingestTimeoutMs ?? DEFAULT_INGEST_TIMEOUT_MS);
    this.#flushIntervalOverride = options.flushIntervalMs;
    this.#fetchFn = () => options.fetchFn ?? globalThis.fetch;
    this.#sampler = sampler;
    this.#onEnabled = onEnabled;
  }

  get enabled(): boolean {
    return !this.#closed && this.#state !== 'disabled';
  }

  get configResolved(): boolean {
    return this.#state !== 'buffering';
  }

  get csrfPath(): string {
    return this.#csrfPath;
  }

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

  enqueue(record: BrowserIngestRecord): void {
    if (this.#closed || this.#state === 'disabled') return;
    this.#queue.push(record);
    this.#trimQueue();
    if (this.#state === 'enabled' && this.#queue.length >= this.#maxBatch && Date.now() >= this.#pausedUntil) {
      void this.flush();
    }
  }

  notifyAuthReady(): void {
    if (this.#state !== 'enabled' || this.#pauseReason !== 'auth') return;
    this.#backoffMs = 0;
    this.#pausedUntil = 0;
    this.#pauseReason = 'none';
  }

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

class BrowserIngestSpanProcessor implements SpanProcessor {
  readonly #batcher: BrowserIngestBatcher;

  constructor(batcher: BrowserIngestBatcher) {
    this.#batcher = batcher;
  }

  onStart(): void {
    // No-op: spans are converted and enqueued on completion.
  }

  onEnd(span: ReadableSpan): void {
    if (!this.#batcher.enabled) return;
    const sc = span.spanContext();
    if ((sc.traceFlags & TraceFlags.SAMPLED) !== TraceFlags.SAMPLED) return;
    const parentSpanId = span.parentSpanContext?.spanId;
    const attrs = sanitizeBrowserAttrs(span.attributes as Record<string, unknown>);
    const events = span.events
      .filter((event) => event.name !== 'exception')
      .slice(0, MAX_EVENTS)
      .map((event) => {
        const eventAttrs = sanitizeBrowserAttrs((event.attributes ?? {}) as Record<string, unknown>);
        return Object.keys(eventAttrs).length > 0
          ? { ts: hrTimeToIso(event.time), name: event.name, attrs: eventAttrs }
          : { ts: hrTimeToIso(event.time), name: event.name };
      });

    let safeError = getSpanSafeError(span as object);
    if (!safeError && span.status.code === SpanStatusCode.ERROR) {
      safeError = { type: 'Error', code: 'UI_SPAN_ERROR' };
    }

    this.#batcher.enqueue({
      signal: 'trace',
      ts: hrTimeToIso(span.startTime),
      startTimeUnixNano: hrTimeToUnixNano(span.startTime),
      endTimeUnixNano: hrTimeToUnixNano(span.endTime),
      traceId: sc.traceId,
      spanId: sc.spanId,
      ...(parentSpanId ? { parentSpanId } : {}),
      name: span.name,
      kind: SPAN_KIND_TO_WIRE[span.kind],
      status: SPAN_STATUS_TO_WIRE[span.status.code],
      durationMs: hrTimeToMs(span.duration),
      attrs,
      ...(events.length > 0 ? { events } : {}),
      ...(safeError ? { error: safeError } : {}),
    });
  }

  forceFlush(): Promise<void> {
    return this.#batcher.flush();
  }

  shutdown(): Promise<void> {
    return this.#batcher.shutdown();
  }
}

let activeTelemetry: BrowserTelemetryHandle | null = null;

export function getBrowserTelemetry(): BrowserTelemetryHandle | null {
  return activeTelemetry;
}

interface PendingDocumentLoad {
  startTime: HrTime;
  endTime: HrTime;
  attrs: Record<string, string | number | boolean>;
}

export function initBrowserTelemetry(options: BrowserTelemetryOptions = {}): BrowserTelemetryHandle {
  if (activeTelemetry) {
    void activeTelemetry.shutdown();
  }

  let docLoadEmitted = false;
  let pendingDocLoad: PendingDocumentLoad | null = null;

  const sampler = new DynamicRatioSampler();
  const batcher = new BrowserIngestBatcher(options, sampler, () => {
    emitPendingDocumentLoad();
  });
  const contextManager = new StackContextManager().enable();
  context.disable();
  context.setGlobalContextManager(contextManager);

  const processor = new BrowserIngestSpanProcessor(batcher);
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': BROWSER_TRACER_NAME }),
    sampler,
    spanProcessors: [processor],
  });
  trace.disable();
  trace.setGlobalTracerProvider(provider);

  const recordMetric = (input: BrowserMetricInput): void => {
    if (!batcher.enabled) return;
    const { ts, timeUnixNano } = nowUnixNano();
    const sc = trace.getSpanContext(context.active());
    batcher.enqueue({
      signal: 'metric',
      ts,
      timeUnixNano,
      ...(sc ? { traceId: sc.traceId, spanId: sc.spanId } : {}),
      name: input.name,
      kind: input.kind,
      ...(input.unit ? { unit: input.unit } : {}),
      attrs: sanitizeBrowserAttrs(input.attrs ?? {}),
      ...(input.value !== undefined ? { value: input.value } : {}),
      ...(input.count !== undefined ? { count: input.count } : {}),
      ...(input.sum !== undefined ? { sum: input.sum } : {}),
      ...(input.min !== undefined ? { min: input.min } : {}),
      ...(input.max !== undefined ? { max: input.max } : {}),
    });
  };

  const recordLog = (input: BrowserLogInput): void => {
    if (!batcher.enabled) return;
    const { ts, timeUnixNano } = nowUnixNano();
    const sc = trace.getSpanContext(context.active());
    const traceId = input.traceId ?? sc?.traceId;
    const spanId = input.spanId ?? sc?.spanId;
    batcher.enqueue({
      signal: 'log',
      ts,
      timeUnixNano,
      ...(traceId ? { traceId } : {}),
      ...(spanId ? { spanId } : {}),
      level: input.level,
      event: input.event,
      attrs: sanitizeBrowserAttrs(input.attrs ?? {}),
      ...(input.error ? { error: input.error } : {}),
    });
  };

  const emitPendingDocumentLoad = (): void => {
    if (docLoadEmitted || !pendingDocLoad || !batcher.configResolved || !batcher.enabled) return;
    docLoadEmitted = true;
    const captured = pendingDocLoad;
    pendingDocLoad = null;
    const span = trace.getTracer(BROWSER_TRACER_NAME).startSpan('ui.document.load', {
      kind: SpanKind.INTERNAL,
      startTime: captured.startTime,
      attributes: captured.attrs,
    });
    span.setStatus({ code: SpanStatusCode.OK });
    span.end(captured.endTime);
  };

  const captureDocumentLoad = (): void => {
    if (docLoadEmitted || pendingDocLoad || !batcher.enabled) return;
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    if (!nav) return;

    const totalEnd = nav.loadEventEnd > 0 ? nav.loadEventEnd : nav.domComplete;
    const originMs = Number.isFinite(performance.timeOrigin) ? performance.timeOrigin : Date.now();
    const navStart = Math.max(0, nav.startTime);
    const navEnd = Math.max(navStart, totalEnd);

    pendingDocLoad = {
      startTime: msToHrTime(originMs + navStart),
      endTime: msToHrTime(originMs + navEnd),
      attrs: {
        'ui.route': currentRouteTemplate(),
        'ui.load.dns_ms': roundMs(nav.domainLookupEnd - nav.domainLookupStart),
        'ui.load.connect_ms': roundMs(nav.connectEnd - nav.connectStart),
        'ui.load.ttfb_ms': roundMs(nav.responseStart - nav.requestStart),
        'ui.load.dom_interactive_ms': roundMs(nav.domInteractive - nav.startTime),
        'ui.load.total_ms': roundMs(totalEnd - nav.startTime),
      },
    };
    emitPendingDocumentLoad();
  };

  const onWindowError = (event: ErrorEvent): void => {
    const safeError = normalizeBrowserError(event.error, 'UNCAUGHT_ERROR');
    const route = currentRouteTemplate();
    recordLog({
      level: 'error',
      event: 'UI_UNCAUGHT_ERROR',
      attrs: { 'ui.route': route, 'error.type': safeError.type, 'error.code': safeError.code },
      error: safeError,
    });
    recordMetric({
      name: 'ui.errors.count',
      kind: 'counter',
      attrs: { 'ui.route': route, 'error.code': safeError.code },
      value: 1,
    });
  };

  const onUnhandledRejection = (event: PromiseRejectionEvent): void => {
    const safeError = normalizeBrowserError(event.reason, 'UNHANDLED_REJECTION');
    const route = currentRouteTemplate();
    recordLog({
      level: 'error',
      event: 'UI_UNHANDLED_REJECTION',
      attrs: { 'ui.route': route, 'error.type': safeError.type, 'error.code': safeError.code },
      error: safeError,
    });
    recordMetric({
      name: 'ui.errors.count',
      kind: 'counter',
      attrs: { 'ui.route': route, 'error.code': safeError.code },
      value: 1,
    });
  };

  const onPageHide = (): void => {
    void batcher.flush({ keepalive: true });
  };

  const onVisibilityChange = (): void => {
    if (document.visibilityState === 'hidden') {
      void batcher.flush({ keepalive: true });
    }
  };

  if (document.readyState === 'complete') {
    captureDocumentLoad();
  } else {
    window.addEventListener('load', captureDocumentLoad, { once: true });
  }
  window.addEventListener('error', onWindowError);
  window.addEventListener('unhandledrejection', onUnhandledRejection);
  window.addEventListener('pagehide', onPageHide);
  document.addEventListener('visibilitychange', onVisibilityChange);

  const ready = batcher.loadConfig();

  const handle: BrowserTelemetryHandle = {
    get enabled() {
      return batcher.enabled;
    },
    get configResolved() {
      return batcher.configResolved;
    },
    get csrfPath() {
      return batcher.csrfPath;
    },
    ready,
    flush: (flushOptions) =>
      flushOptions?.keepalive ? batcher.flush(flushOptions) : provider.forceFlush(),
    recordMetric,
    recordLog,
    notifyAuthReady: () => batcher.notifyAuthReady(),
    runSerializedCsrfFetch: (doFetch, signal) => batcher.runSerializedCsrfFetch(doFetch, signal),
    runSerializedSessionFetch: (doFetch, signal) => batcher.runSerializedSessionFetch(doFetch, signal),
    shutdown: async () => {
      window.removeEventListener('load', captureDocumentLoad);
      window.removeEventListener('error', onWindowError);
      window.removeEventListener('unhandledrejection', onUnhandledRejection);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      pendingDocLoad = null;
      await provider.shutdown();
      contextManager.disable();
      if (activeTelemetry === handle) {
        trace.disable();
        context.disable();
        activeTelemetry = null;
      }
    },
  };

  activeTelemetry = handle;
  return handle;
}
