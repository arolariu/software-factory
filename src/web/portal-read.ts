import { context, type Context } from '@opentelemetry/api';
import { opaqueIdSegment } from '../shared/api/opaque-id.js';
import type { ApiDto, ApiProblem } from '../shared/api/schemas.js';
import { tracedFetch } from './telemetry/fetch.js';

export class PortalReadError extends Error {
  readonly code: string;
  readonly status: number;
  readonly fields: { field: string; code: string }[];
  readonly existingId: string | undefined;
  readonly effectFailed: boolean;
  constructor(code: string, status: number, fields: { field: string; code: string }[] = [], existingId?: string, effectFailed = false) {
    super(code);
    this.code = code;
    this.status = status;
    this.fields = fields;
    this.existingId = existingId;
    this.effectFailed = effectFailed;
  }

  // The error for a failed response, from its problem body when it has one.
  static async from(response: Response): Promise<PortalReadError> {
    const body = await response.json().catch(() => undefined) as ApiProblem | undefined;
    return new PortalReadError(body?.code ?? '', response.status, body?.fields, body?.existingId, response.headers.get('X-Effect-State') === 'failed');
  }
}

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

const ownerId = new RegExp(`^${opaqueIdSegment}$`);

// Only a confirmed sign-out returns null. An unavailable or incomplete read cannot change the owner.
export async function readOwner(signal: AbortSignal, traceContext?: Context): Promise<ApiDto<'me'> | null> {
  let owner: ApiDto<'me'>;
  try {
    owner = await readPortal<ApiDto<'me'>>('/api/me', signal, undefined, traceContext);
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

export function accessProblem(error: unknown) {
  if (!(error instanceof PortalReadError)) return;
  if (error.status === 401 || error.code === 'AUTH_REQUIRED') return 'AUTH_REQUIRED';
  if (error.code === 'ACCESS_UNVERIFIED') return 'ACCESS_UNVERIFIED';
  if (error.code === 'CSRF_INVALID') return undefined;
  if (error.status === 403 || error.code === 'ACCESS_DENIED') return 'ACCESS_DENIED';
  return undefined;
}

export function problemCode(error: unknown) {
  return error instanceof PortalReadError ? error.code : undefined;
}

export function problemFields(error: unknown) {
  return error instanceof PortalReadError ? error.fields : [];
}

export function requestVersion() {
  let version = 0;
  return { next: () => ++version, current: (ticket: number) => version === ticket };
}

type CatalogRead = {
  controller: AbortController;
  signals: Set<AbortSignal>;
  listeners: Map<AbortSignal, () => void>;
  promise: Promise<ApiDto<'copilotCatalog'>>;
};
const catalogReads = new Map<string, CatalogRead>();

export function readCopilotCatalog(
  accountId: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<ApiDto<'copilotCatalog'>> {
  const parentCtx = traceContext ?? context.active();
  const path = `/api/copilot/accounts/${encodeURIComponent(accountId)}/catalog`;
  const active = catalogReads.get(path);
  if (active) {
    trackCatalogRead(active, signal);
    return active.promise;
  }
  const entry = {
    controller: new AbortController(),
    signals: new Set<AbortSignal>(),
    listeners: new Map<AbortSignal, () => void>(),
  } as CatalogRead;
  entry.promise = readPortal<ApiDto<'csrf'>>('/api/auth/csrf', entry.controller.signal, undefined, parentCtx)
    .then(({ csrfToken }) => readPortal<ApiDto<'copilotCatalog'>>(path, entry.controller.signal, {
      method: 'POST', headers: { 'X-CSRF-Token': csrfToken },
    }, parentCtx))
    .finally(() => {
      catalogReads.delete(path);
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
