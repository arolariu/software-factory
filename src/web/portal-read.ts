import type { ApiProblem } from '../shared/api/schemas.js';

export class PortalReadError extends Error {
  readonly code: string;
  readonly status: number;
  readonly fields: { field: string; code: string }[];
  readonly existingId: string | undefined;
  constructor(code: string, status: number, fields: { field: string; code: string }[] = [], existingId?: string) {
    super(code);
    this.code = code;
    this.status = status;
    this.fields = fields;
    this.existingId = existingId;
  }

  // The error for a failed response, from its problem body when it has one.
  static async from(response: Response): Promise<PortalReadError> {
    const body = await response.json().catch(() => undefined) as ApiProblem | undefined;
    return new PortalReadError(body?.code ?? '', response.status, body?.fields, body?.existingId);
  }
}

export async function readPortal<T>(url: string, signal: AbortSignal, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, signal });
  if (!response.ok) throw await PortalReadError.from(response);
  return await response.json() as T;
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
