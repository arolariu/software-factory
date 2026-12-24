import { context, type Context } from '@opentelemetry/api';
import { OPAQUE_ID_PATTERN } from '../../../shared/core/constants.js';
import type { ApiProblem } from '../../../shared/core/schemas.js';
import type { CopilotCatalogDto, CsrfDto, MeDto } from '../../../shared/slices/identity/schemas.js';
import { tracedFetch } from '../telemetry/fetch.js';

/**
 * Structured HTTP error parsed from a non-2xx portal API response and its RFC 9457 problem body.
 */
export class PortalReadError extends Error {
  readonly code: string;
  readonly status: number;
  readonly fields: { field: string; code: string }[];
  readonly existingId: string | undefined;
  readonly effectFailed: boolean;
  readonly effectUncertain: boolean;
  constructor(
    code: string, status: number, fields: { field: string; code: string }[] = [], existingId?: string,
    effectFailed = false, effectUncertain = false,
  ) {
    super(code);
    this.code = code;
    this.status = status;
    this.fields = fields;
    this.existingId = existingId;
    this.effectFailed = effectFailed;
    this.effectUncertain = effectUncertain;
  }

  /** Builds a {@link PortalReadError} from a failed `Response`, extracting JSON problem details when present. */
  static async from(response: Response): Promise<PortalReadError> {
    const body = await response.json().catch(() => undefined) as ApiProblem | undefined;
    const effect = response.headers.get('X-Effect-State');
    return new PortalReadError(body?.code ?? '', response.status, body?.fields, body?.existingId, effect === 'failed', effect === 'uncertain');
  }
}

/**
 * Performs a traced portal `fetch` and parses its JSON body, throwing {@link PortalReadError} on non-OK responses.
 */
export async function readPortal<T>(
  url: string,
  signal: AbortSignal,
  init?: RequestInit,
  traceContext?: Context,
): Promise<T> {
  const parentCtx = traceContext ?? context.active();
  const response = await tracedFetch(url, { ...init, signal }, parentCtx);
  if (!response.ok) throw await PortalReadError.from(response);
  return await response.json() as T;
}

/** Reads a customization store, preserving the initiating UI action's trace context. */
export function readStore<T>(url: string, signal: AbortSignal, traceContext?: Context): Promise<T> {
  return readPortal<T>(url, signal, undefined, traceContext);
}

/** Sends a store mutation and its CSRF read under the same trace and cancellation signal. */
export async function sendStore<T>(
  url: string,
  method: 'POST' | 'PUT' | 'DELETE',
  body: object | undefined,
  signal: AbortSignal,
  traceContext: Context = context.active(),
): Promise<T | undefined> {
  const { csrfToken } = await readStore<CsrfDto>('/api/auth/csrf', signal, traceContext);
  const response = await tracedFetch(
    url,
    {
      method,
      signal,
      headers: { 'X-CSRF-Token': csrfToken, ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }),
    },
    traceContext,
  );
  if (!response.ok) throw await PortalReadError.from(response);
  return response.status === 204 ? undefined : (await response.json()) as T;
}

const ownerId = new RegExp(OPAQUE_ID_PATTERN);

/**
 * Reads `/api/me` and validates the owner identity envelope, returning `null` only on confirmed `401` sign-out.
 */
export async function readOwner(signal: AbortSignal, traceContext?: Context): Promise<MeDto | null> {
  let owner: MeDto;
  try {
    owner = await readPortal<MeDto>('/api/me', signal, undefined, traceContext);
  } catch (error) {
    if (error instanceof PortalReadError && error.status === 401) return null;
    throw error;
  }
  if (typeof owner?.user?.id !== 'string' || !ownerId.test(owner.user.id) ||
      typeof owner.user.displayName !== 'string' || !Array.isArray(owner.accounts)) {
    throw new Error('Invalid account response');
  }
  return owner;
}

/** Classifies authentication or repository-access failures (`'AUTH_REQUIRED' | 'ACCESS_UNVERIFIED' | 'ACCESS_DENIED'`). */
export function accessProblem(error: unknown) {
  if (!(error instanceof PortalReadError)) return;
  if (error.status === 401 || error.code === 'AUTH_REQUIRED') return 'AUTH_REQUIRED';
  if (error.code === 'ACCESS_UNVERIFIED') return 'ACCESS_UNVERIFIED';
  if (error.code === 'CSRF_INVALID') return undefined;
  if (error.status === 403 || error.code === 'ACCESS_DENIED') return 'ACCESS_DENIED';
  return undefined;
}

/** Extracts the machine-readable `code` from a {@link PortalReadError}, or `undefined` for other errors. */
export function problemCode(error: unknown) {
  return error instanceof PortalReadError ? error.code : undefined;
}

/** Extracts field-level validation issues from a {@link PortalReadError}, or `[]` for other errors. */
export function problemFields(error: unknown) {
  return error instanceof PortalReadError ? error.fields : [];
}

/** Creates a monotonic ticket generator used to discard stale out-of-order async responses. */
export function requestVersion() {
  let version = 0;
  return { next: () => ++version, current: (ticket: number) => version === ticket };
}

type CatalogRead = {
  controller: AbortController;
  signals: Set<AbortSignal>;
  listeners: Map<AbortSignal, () => void>;
  promise: Promise<CopilotCatalogDto>;
};
const catalogReads = new Map<string, CatalogRead>();

/**
 * Fetches `/api/copilot/accounts/:id/catalog` with CSRF protection, deduplicating concurrent reads for the same account.
 */
export function readCopilotCatalog(
  accountId: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<CopilotCatalogDto> {
  const parentCtx = traceContext ?? context.active();
  const path = `/api/copilot/accounts/${encodeURIComponent(accountId)}/catalog`;
  const active = catalogReads.get(path);
  if (active && !active.controller.signal.aborted) {
    trackCatalogRead(active, signal);
    return active.promise;
  }
  const entry = {
    controller: new AbortController(),
    signals: new Set<AbortSignal>(),
    listeners: new Map<AbortSignal, () => void>(),
  } as CatalogRead;
  entry.promise = readPortal<CsrfDto>('/api/auth/csrf', entry.controller.signal, undefined, parentCtx)
    .then(({ csrfToken }) => readPortal<CopilotCatalogDto>(path, entry.controller.signal, {
      method: 'POST', headers: { 'X-CSRF-Token': csrfToken },
    }, parentCtx))
    .finally(() => {
      if (catalogReads.get(path) === entry) catalogReads.delete(path);
      for (const [tracked, listener] of entry.listeners) tracked.removeEventListener('abort', listener);
    });
  trackCatalogRead(entry, signal);
  catalogReads.set(path, entry);
  return entry.promise;
}

function trackCatalogRead(read: CatalogRead, signal: AbortSignal) {
  if (read.signals.has(signal)) return;
  const abort = () => {
    if ([...read.signals].every((tracked) => tracked.aborted)) read.controller.abort();
  };
  read.signals.add(signal);
  read.listeners.set(signal, abort);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
}
