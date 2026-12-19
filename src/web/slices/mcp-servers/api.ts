import { context, type Context } from '@opentelemetry/api';
import type { CsrfDto } from '../../../shared/slices/identity/schemas.js';
import type { McpServerPage } from '../../../shared/slices/mcp-servers/schemas.js';
import { PortalReadError, readPortal } from '../../shell/http/client.js';
import { tracedFetch } from '../../shell/telemetry/fetch.js';
import {
  MCP_LISTING_REASON_MESSAGES,
  MCP_PLACE_FIELD_MESSAGES,
  MCP_SERVERS_API_PATH,
  MCP_STATIC_FIELD_MESSAGES,
  MCP_TEXT_INVALID_SUFFIX,
} from './constants.js';

export function listMcpServers(archived: boolean, cursor: string | undefined, signal: AbortSignal, traceContext?: Context): Promise<McpServerPage> {
  const query = new URLSearchParams({ archived: String(archived) });
  if (cursor) query.set('cursor', cursor);
  return readStore(`${MCP_SERVERS_API_PATH}?${query}`, signal, traceContext);
}

/** Performs a traced JSON GET against an MCP servers store endpoint. */
export function readStore<T>(url: string, signal: AbortSignal, traceContext?: Context): Promise<T> {
  return readPortal<T>(url, signal, undefined, traceContext ?? context.active());
}

async function dispatchStore(
  url: string,
  method: 'POST' | 'PUT' | 'DELETE',
  body: object | undefined,
  signal: AbortSignal,
  traceContext?: Context,
  isCurrent?: () => boolean,
): Promise<Response | undefined> {
  const parentCtx = traceContext ?? context.active();
  const { csrfToken } = await readPortal<CsrfDto>('/api/auth/csrf', signal, undefined, parentCtx);
  if (isCurrent && (signal.aborted || !isCurrent())) return;
  const response = await tracedFetch(
    url,
    {
      method,
      signal,
      headers: { 'X-CSRF-Token': csrfToken, ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }),
    },
    parentCtx,
  );
  if (!response.ok) throw await PortalReadError.from(response);
  return response;
}

/** Performs a CSRF-protected JSON mutation against an MCP servers endpoint, returning `undefined` on `204`. */
export async function sendStore<T>(
  url: string,
  method: 'POST' | 'PUT' | 'DELETE',
  body: object | undefined,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<T | undefined> {
  const response = await dispatchStore(url, method, body, signal, traceContext);
  return !response || response.status === 204 ? undefined : ((await response.json()) as T);
}

/** Returns false only if the reviewed removal was cancelled before dispatch. */
export async function deleteServerSecret(
  serverId: string, name: string, signal: AbortSignal, isCurrent: () => boolean, traceContext?: Context,
): Promise<boolean> {
  const url = `${MCP_SERVERS_API_PATH}/${encodeURIComponent(serverId)}/secrets/${encodeURIComponent(name)}`;
  return !!await dispatchStore(url, 'DELETE', undefined, signal, traceContext, isCurrent);
}

/** Formats an MCP server validation field problem into an actionable sentence naming its server and field. */
export function fieldMessage(problem: { field: string; code: string }): string {
  const place = problem.field.replace(/^(servers\.[^.]+)\./, '$1 · ');
  if (problem.code === 'TEXT_INVALID') {
    return `${place} ${MCP_TEXT_INVALID_SUFFIX}`;
  }
  const placeMessage = MCP_PLACE_FIELD_MESSAGES[problem.code];
  if (placeMessage !== undefined) {
    return `${place}: ${placeMessage}`;
  }
  const message = MCP_STATIC_FIELD_MESSAGES[problem.code] ?? problem.code;
  return /^servers\./.test(problem.field) && !message.startsWith(place) ? `${place}: ${message}` : message;
}

/** Translates a failed remote MCP tool-listing reason code into an actionable owner message. */
export function listingMessage(reason: string): string {
  return MCP_LISTING_REASON_MESSAGES[reason] ?? `The server's tools couldn't be listed (${reason}).`;
}

/** Formats a singular/plural hidden Unicode character count badge label. */
export function hiddenCharactersLabel(count: number): string {
  return count === 1 ? '1 hidden character' : `${count} hidden characters`;
}
