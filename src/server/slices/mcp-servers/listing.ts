import { addAbortListener } from 'node:events';
import {
  ListingFailure,
  type HttpReply,
  type HttpTransport,
} from '../../core/security/network-guard.js';
import { domainOperation } from '../../core/telemetry/domain.js';
import {
  MCP_LISTING_CLIENT_INFO,
  MCP_LISTING_LIMITS,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
} from './constants.js';
import type { ListedToolInput } from './tool-definitions.js';

export {
  ListingFailure,
  type HttpReply,
  type HttpTransport,
  type ListingReason,
} from '../../core/security/network-guard.js';

/** MCP Streamable HTTP protocol versions accepted by `listRemoteTools` and the Factory MCP gateway. */
export const supportedProtocolVersions = SUPPORTED_MCP_PROTOCOL_VERSIONS;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isSupported = (version: unknown): version is (typeof supportedProtocolVersions)[number] =>
  supportedProtocolVersions.some((supported) => supported === version);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function refuseStatus(status: number): void {
  if (status >= 300 && status < 400) throw new ListingFailure('REDIRECT_REFUSED');
  if (status === 401 || status === 403) throw new ListingFailure('AUTH_FAILED');
  if (status < 200 || status >= 300) throw new ListingFailure('HTTP_ERROR');
}

function eventData(stream: string): string[] {
  const events: string[] = [];
  let data: string[] = [];
  for (const line of [...stream.split(/\r\n|\r|\n/), '']) {
    if (line === '') {
      if (data.length > 0) events.push(data.join('\n'));
      data = [];
    } else if (line === 'data' || line.startsWith('data:')) {
      data.push(line.slice(line.startsWith('data: ') ? 6 : 5));
    }
  }
  return events;
}

function messageFor(reply: HttpReply, id: number): Record<string, unknown> {
  const mediaType = (reply.headers['content-type'] ?? '').replace(/;.*/s, '').trim().toLowerCase();
  const payloads =
    mediaType === 'text/event-stream'
      ? eventData(reply.body)
      : mediaType === 'application/json'
        ? [reply.body]
        : [];
  const message = payloads
    .map(parseJson)
    .find(
      (item): item is Record<string, unknown> =>
        isRecord(item) && item['id'] === id && !('method' in item) && ('result' in item || 'error' in item),
    );
  if (!message) throw new ListingFailure('MALFORMED_RESPONSE');
  return message;
}

/** Optional budget and telemetry overrides for {@link listRemoteTools}. */
export interface ListRemoteToolsOptions {
  /** Whole-handshake deadline in milliseconds (defaults to `15_000`, capped by `endpoint.timeoutMs`). */
  readonly deadlineMs?: number | undefined;
  /** Maximum cursor pages read from `tools/list` (defaults to `10`). */
  readonly maxPages?: number | undefined;
  /** Maximum tools collected across all pages (defaults to `500`). */
  readonly maxTools?: number | undefined;
  /** Optional MCP server ID attached to telemetry spans. */
  readonly serverId?: string | undefined;
}

/**
 * Performs an MCP Streamable HTTP `initialize` + paginated `tools/list` exchange over `transport`
 * within a single bounded deadline, throwing {@link ListingFailure} on protocol/HTTP/budget errors.
 */
export async function listRemoteTools(
  endpoint: { url: string; headers: Record<string, string>; timeoutMs: number },
  transport: HttpTransport,
  options: ListRemoteToolsOptions = {},
): Promise<ListedToolInput[]> {
  return domainOperation(
    'mcp.list_tools',
    {
      'capability.kind': 'mcp',
      'capability.action': 'list_tools',
      ...(options.serverId ? { 'mcp.id': options.serverId } : {}),
    },
    async () => {
      const {
        deadlineMs = MCP_LISTING_LIMITS.deadlineMs,
        maxPages = MCP_LISTING_LIMITS.maxPages,
        maxTools = MCP_LISTING_LIMITS.maxTools,
      } = options;
      const deadline = new AbortController();
      const { signal } = deadline;
      const expired = Promise.withResolvers<never>();
      const expiry = addAbortListener(signal, () => expired.reject(signal.reason));
      const timer = setTimeout(
        () => deadline.abort(new ListingFailure('TIMEOUT')),
        Math.min(endpoint.timeoutMs, deadlineMs),
      );
      let sessionHeaders: Record<string, string> = {};
      let lastId = 0;

      const post = async (message: Record<string, unknown>) => {
        const headers = {
          ...endpoint.headers,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...sessionHeaders,
        };
        const body = JSON.stringify({ jsonrpc: '2.0', ...message });
        const reply = await Promise.race([
          transport({ url: endpoint.url, headers, body, signal, maxBytes: MCP_LISTING_LIMITS.replyBytes }),
          expired.promise,
        ]);
        refuseStatus(reply.status);
        return reply;
      };

      const call = async (method: string, params?: Record<string, unknown>) => {
        const id = ++lastId;
        const reply = await post({ id, method, ...(params && { params }) });
        const message = messageFor(reply, id);
        if ('error' in message) throw new ListingFailure('SERVER_ERROR');
        const result = message['result'];
        if (!isRecord(result)) throw new ListingFailure('MALFORMED_RESPONSE');
        return { reply, result };
      };

      try {
        const initialized = await call('initialize', {
          protocolVersion: supportedProtocolVersions[0],
          capabilities: {},
          clientInfo: MCP_LISTING_CLIENT_INFO,
        });
        const version = initialized.result['protocolVersion'];
        if (!isSupported(version)) throw new ListingFailure('UNSUPPORTED_PROTOCOL');
        const sessionId = initialized.reply.headers['mcp-session-id'];
        sessionHeaders = { ...(sessionId && { 'Mcp-Session-Id': sessionId }), 'MCP-Protocol-Version': version };
        await post({ method: 'notifications/initialized' });

        const tools: unknown[] = [];
        let cursor: string | undefined;
        for (let page = 1; ; page++) {
          const { result } = await call('tools/list', cursor === undefined ? undefined : { cursor });
          const listed = result['tools'];
          if (!Array.isArray(listed)) throw new ListingFailure('MALFORMED_RESPONSE');
          if (tools.length + listed.length > maxTools) throw new ListingFailure('TOO_MANY_TOOLS');
          tools.push(...listed);
          const next = result['nextCursor'];
          if (typeof next !== 'string') return tools as ListedToolInput[];
          if (page >= maxPages) throw new ListingFailure('TOO_MANY_TOOLS');
          cursor = next;
        }
      } finally {
        clearTimeout(timer);
        expiry[Symbol.dispose]();
      }
    },
    () => false,
    false,
  );
}
