import { addAbortListener } from 'node:events';
import { domainOperation } from '../telemetry/domain.js';
import type { ListedToolInput } from './tool-definitions.js';

// Header names are in lower case.
export interface HttpReply {
  status: number;
  headers: Record<string, string>;
  body: string;
}

// Every request is a POST.
export type HttpTransport = (request: {
  url: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
  maxBytes: number;
}) => Promise<HttpReply>;

export type ListingReason =
  | 'PRIVATE_ADDRESS' | 'REDIRECT_REFUSED' | 'AUTH_FAILED' | 'HTTP_ERROR' | 'TIMEOUT' | 'RESPONSE_TOO_LARGE' | 'MALFORMED_RESPONSE'
  | 'UNSUPPORTED_PROTOCOL' | 'SERVER_ERROR' | 'TOO_MANY_TOOLS' | 'NETWORK_ERROR';

export class ListingFailure extends Error {
  readonly reason: ListingReason;

  constructor(reason: ListingReason) {
    super(`The MCP tool listing failed: ${reason}.`);
    this.reason = reason;
  }
}

export const supportedProtocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;

const listingLimits = { deadlineMs: 15_000, maxPages: 10, maxTools: 500, replyBytes: 1_048_576 } as const;
const clientInfo = { name: 'software-factory', version: '0.1.0' };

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

// The data of each event in a text/event-stream body: its `data` lines, joined with "\n". Lines end in CRLF, CR or LF, and
// comments and other fields are skipped, `id` included: in Streamable HTTP it's a resumption cursor, not a JSON-RPC id.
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

// The first JSON-RPC response to request `id` in the reply. Ids are scoped to their sender, so a server's own requests and
// notifications, which carry a `method`, are skipped even when their id is ours.
function messageFor(reply: HttpReply, id: number): Record<string, unknown> {
  const mediaType = (reply.headers['content-type'] ?? '').replace(/;.*/s, '').trim().toLowerCase();
  const payloads = mediaType === 'text/event-stream' ? eventData(reply.body) : mediaType === 'application/json' ? [reply.body] : [];
  const message = payloads.map(parseJson).find((item): item is Record<string, unknown> =>
    isRecord(item) && item['id'] === id && !('method' in item) && ('result' in item || 'error' in item));
  if (!message) throw new ListingFailure('MALFORMED_RESPONSE');
  return message;
}

export async function listRemoteTools(
  endpoint: { url: string; headers: Record<string, string>; timeoutMs: number },
  transport: HttpTransport,
  options: { deadlineMs?: number; maxPages?: number; maxTools?: number; serverId?: string } = {},
): Promise<ListedToolInput[]> {
  return domainOperation(
    'mcp.list_tools',
    {
      'capability.kind': 'mcp',
      'capability.action': 'list_tools',
      ...(options.serverId ? { 'mcp.id': options.serverId } : {}),
    },
    async () => {
      const { deadlineMs = listingLimits.deadlineMs, maxPages = listingLimits.maxPages, maxTools = listingLimits.maxTools } = options;
      // One deadline covers the whole listing. Every request gets its signal, and a request still pending at the deadline is
      // abandoned, even by a transport that ignores the signal.
      const deadline = new AbortController();
      const { signal } = deadline;
      const expired = Promise.withResolvers<never>();
      const expiry = addAbortListener(signal, () => expired.reject(signal.reason));
      const timer = setTimeout(() => deadline.abort(new ListingFailure('TIMEOUT')), Math.min(endpoint.timeoutMs, deadlineMs));
      let sessionHeaders: Record<string, string> = {};
      let lastId = 0;

      const post = async (message: Record<string, unknown>) => {
        const headers = {
          ...endpoint.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...sessionHeaders,
        };
        const body = JSON.stringify({ jsonrpc: '2.0', ...message });
        const reply = await Promise.race([
          transport({ url: endpoint.url, headers, body, signal, maxBytes: listingLimits.replyBytes }), expired.promise,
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
        const initialized = await call('initialize', { protocolVersion: supportedProtocolVersions[0], capabilities: {}, clientInfo });
        const version = initialized.result['protocolVersion'];
        if (!isSupported(version)) throw new ListingFailure('UNSUPPORTED_PROTOCOL');
        const sessionId = initialized.reply.headers['mcp-session-id'];
        sessionHeaders = { ...(sessionId && { 'Mcp-Session-Id': sessionId }), 'MCP-Protocol-Version': version };
        await post({ method: 'notifications/initialized' });
        // The tools are untrusted: recording the listing checks each one.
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
