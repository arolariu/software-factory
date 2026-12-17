import { addAbortListener } from 'node:events';
import {
  createGuardedTransport,
  ListingFailure,
  type HttpReply,
  type HttpTransport,
} from '../../core/security/network-guard.js';
import {
  supportedProtocolVersions,
  toToolDefinition,
  type ListedToolInput,
  type ToolDefinition,
} from '../mcp-servers/module.js';
import { sanitizeErrorMessage } from './audit.js';
import {
  DEFAULT_MCP_CALL_TIMEOUT_MS,
  DEFAULT_MCP_IDLE_TIMEOUT_MS,
  DEFAULT_MCP_INIT_TIMEOUT_MS,
  DEFAULT_MCP_MAX_LISTED_TOOLS,
  DEFAULT_MCP_MAX_LISTING_PAGES,
  DEFAULT_MCP_MAX_RESULT_BYTES,
  HTTP_STATUS_ERROR_DETAIL_MAX_LENGTH,
  MCP_CANCEL_NOTIFICATION_TIMEOUT_MS,
  MCP_ENVELOPE_OVERHEAD_BYTES,
  MCP_GATEWAY_CLIENT_INFO,
} from './constants.js';

/** Machine-readable failure codes emitted by {@link RemoteMcpClient}. */
export type RemoteMcpErrorCode =
  | 'PRIVATE_ADDRESS'
  | 'REDIRECT_REFUSED'
  | 'SERVER_AUTH_FAILED'
  | 'SERVER_FAILED'
  | 'CALL_TIMEOUT'
  | 'RESULT_TOO_LARGE';

/** Typed error thrown when a guarded remote Streamable HTTP MCP request fails. */
export class RemoteMcpError extends Error {
  readonly code: RemoteMcpErrorCode;

  constructor(code: RemoteMcpErrorCode, message: string) {
    super(message);
    this.name = 'RemoteMcpError';
    this.code = code;
  }
}

/** Parsed payload returned by a remote MCP `tools/call` invocation. */
export interface RemoteToolCallReply {
  isError: boolean;
  content: unknown;
  structuredContent?: unknown;
}

/** Configuration options for {@link createRemoteMcpClient}. */
export interface RemoteMcpClientOptions {
  url: string;
  headers: Record<string, string>;
  secretValues: readonly string[];
  timeoutMs: number;
  transport?: HttpTransport;
  initTimeoutMs?: number;
  callTimeoutMs?: number;
  idleTimeoutMs?: number;
  maxResultBytes?: number;
  maxListingPages?: number;
  maxListedTools?: number;
  now?: () => number;
  onIdle?: () => void;
}

/** Guarded Streamable HTTP MCP client supporting initialization, live tool-definition lookup, and bounded calls. */
export interface RemoteMcpClient {
  ensureInitialized(): Promise<void>;
  getLiveDefinition(toolName: string): ToolDefinition | undefined;
  getListedTools(): readonly ListedToolInput[];
  callTool(toolName: string, args: Record<string, unknown>): Promise<RemoteToolCallReply>;
  getLastUsedAt(): number;
  isClosed(): boolean;
  close(): void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isSupportedProtocol = (version: unknown): version is (typeof supportedProtocolVersions)[number] =>
  supportedProtocolVersions.some((supported) => supported === version);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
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

/** Creates a guarded Streamable HTTP MCP client with SSRF protection, secret scrubbing, and idle eviction. */
export function createRemoteMcpClient(options: RemoteMcpClientOptions): RemoteMcpClient {
  const {
    url,
    timeoutMs,
    transport = createGuardedTransport(),
    initTimeoutMs = DEFAULT_MCP_INIT_TIMEOUT_MS,
    callTimeoutMs = DEFAULT_MCP_CALL_TIMEOUT_MS,
    idleTimeoutMs = DEFAULT_MCP_IDLE_TIMEOUT_MS,
    maxResultBytes = DEFAULT_MCP_MAX_RESULT_BYTES,
    maxListingPages = DEFAULT_MCP_MAX_LISTING_PAGES,
    maxListedTools = DEFAULT_MCP_MAX_LISTED_TOOLS,
    now = Date.now,
    onIdle,
  } = options;

  let authHeaders: Record<string, string> = { ...options.headers };
  let secretValues: string[] = [...options.secretValues];
  let sessionHeaders: Record<string, string> = {};
  let lastId = 0;
  let initialized = false;
  let toolsListStale = false;
  let closed = false;
  let initPromise: Promise<void> | null = null;
  let listedTools: ListedToolInput[] = [];
  let liveDefinitions = new Map<string, ToolDefinition>();
  let lastUsedAt = now();
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const activeControllers = new Set<AbortController>();

  const maxHttpReplyBytes = maxResultBytes + MCP_ENVELOPE_OVERHEAD_BYTES;
  const scrub = (text: string, secrets: readonly string[]) => sanitizeErrorMessage(text, secrets);

  function resetIdleTimer(): void {
    if (closed) return;
    lastUsedAt = now();
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    idleTimer = setTimeout(() => {
      close();
      onIdle?.();
    }, idleTimeoutMs);
    idleTimer.unref();
  }

  function mapError(error: unknown, secrets: readonly string[]): RemoteMcpError {
    if (error instanceof RemoteMcpError) return error;
    if (error instanceof ListingFailure) {
      switch (error.reason) {
        case 'PRIVATE_ADDRESS':
          return new RemoteMcpError('PRIVATE_ADDRESS', 'MCP server address is not a public IP address.');
        case 'REDIRECT_REFUSED':
          return new RemoteMcpError('REDIRECT_REFUSED', 'MCP server returned a redirect, which is refused.');
        case 'AUTH_FAILED':
          return new RemoteMcpError('SERVER_AUTH_FAILED', 'MCP server rejected authentication credentials.');
        case 'RESPONSE_TOO_LARGE':
          return new RemoteMcpError('RESULT_TOO_LARGE', 'MCP server response exceeded the 1 MiB limit.');
        case 'TIMEOUT':
          return new RemoteMcpError('SERVER_FAILED', 'MCP server handshake or listing timed out.');
        default:
          return new RemoteMcpError('SERVER_FAILED', scrub(error.message, secrets));
      }
    }
    const raw = error instanceof Error && error.message.length > 0 ? error.message : 'MCP server request failed.';
    return new RemoteMcpError('SERVER_FAILED', scrub(raw, secrets));
  }

  function assertHttpStatus(reply: HttpReply, secrets: readonly string[]): void {
    if (reply.status >= 300 && reply.status < 400) {
      throw new RemoteMcpError('REDIRECT_REFUSED', 'MCP server returned a redirect, which is refused.');
    }
    if (reply.status === 401 || reply.status === 403) {
      throw new RemoteMcpError('SERVER_AUTH_FAILED', 'MCP server rejected authentication credentials.');
    }
    if (reply.status < 200 || reply.status >= 300) {
      const scrubbed = sanitizeErrorMessage(reply.body, secrets, HTTP_STATUS_ERROR_DETAIL_MAX_LENGTH);
      const detail = scrubbed.length > 0 ? `: ${scrubbed}` : '';
      throw new RemoteMcpError('SERVER_FAILED', `MCP server returned HTTP ${reply.status}${detail}`);
    }
  }

  function parseResponseMessage(
    reply: HttpReply,
    id: number,
    secrets: readonly string[],
  ): Record<string, unknown> {
    if (Buffer.byteLength(reply.body, 'utf8') > maxHttpReplyBytes) {
      throw new RemoteMcpError('RESULT_TOO_LARGE', 'MCP server response exceeded the 1 MiB limit.');
    }
    const mediaType = (reply.headers['content-type'] ?? '').replace(/;.*/s, '').trim().toLowerCase();
    const payloads = mediaType === 'text/event-stream'
      ? eventData(reply.body)
      : mediaType === 'application/json'
        ? [reply.body]
        : [];
    const parsed = payloads.map(parseJson);
    for (const item of parsed) {
      if (isRecord(item) && item['method'] === 'notifications/tools/list_changed') {
        toolsListStale = true;
      }
    }
    const message = parsed.find((item): item is Record<string, unknown> =>
      isRecord(item) && item['id'] === id && !('method' in item) && ('result' in item || 'error' in item));
    if (!message) {
      throw new RemoteMcpError('SERVER_FAILED', 'Malformed MCP server response.');
    }
    if ('error' in message) {
      const errObj = message['error'];
      const errMsg = isRecord(errObj) && typeof errObj['message'] === 'string'
        ? errObj['message']
        : 'MCP server returned an error.';
      throw new RemoteMcpError('SERVER_FAILED', scrub(errMsg, secrets));
    }
    return message;
  }

  async function postJsonRpc(
    message: Record<string, unknown>,
    signal: AbortSignal,
    expiredPromise: Promise<never>,
    secrets: readonly string[],
  ): Promise<HttpReply> {
    const headers: Record<string, string> = {
      ...authHeaders,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...sessionHeaders,
    };
    const body = JSON.stringify({ jsonrpc: '2.0', ...message });
    const reply = await Promise.race([
      transport({ url, headers, body, signal, maxBytes: maxHttpReplyBytes }),
      expiredPromise,
    ]);
    assertHttpStatus(reply, secrets);
    return reply;
  }

  async function fetchToolsList(
    signal: AbortSignal,
    expiredPromise: Promise<never>,
    secrets: readonly string[],
  ): Promise<void> {
    const rawTools: ListedToolInput[] = [];
    const definitions = new Map<string, ToolDefinition>();
    let cursor: string | undefined;

    for (let page = 1; ; page++) {
      const id = ++lastId;
      const reply = await postJsonRpc(
        { id, method: 'tools/list', ...(cursor !== undefined && { params: { cursor } }) },
        signal,
        expiredPromise,
        secrets,
      );
      const message = parseResponseMessage(reply, id, secrets);
      const result = message['result'];
      if (!isRecord(result) || !Array.isArray(result['tools'])) {
        throw new RemoteMcpError('SERVER_FAILED', 'Malformed MCP tools/list response.');
      }
      const listed = result['tools'] as ListedToolInput[];
      if (rawTools.length + listed.length > maxListedTools) {
        throw new RemoteMcpError('SERVER_FAILED', 'MCP server returned too many tools.');
      }
      for (const item of listed) {
        let def: ToolDefinition;
        try {
          def = toToolDefinition(item);
        } catch {
          throw new RemoteMcpError('SERVER_FAILED', 'MCP server returned an invalid tool definition.');
        }
        if (definitions.has(def.name)) {
          throw new RemoteMcpError('SERVER_FAILED', 'MCP server returned duplicate tool names.');
        }
        definitions.set(def.name, def);
        rawTools.push(item);
      }
      const next = result['nextCursor'];
      if (typeof next !== 'string') break;
      if (page >= maxListingPages) {
        throw new RemoteMcpError('SERVER_FAILED', 'MCP server exceeded the tool listing page limit.');
      }
      cursor = next;
    }

    listedTools = rawTools;
    liveDefinitions = definitions;
    toolsListStale = false;
  }

  async function runInitializeOrRefresh(): Promise<void> {
    const secrets = secretValues;
    const controller = new AbortController();
    activeControllers.add(controller);
    const expired = Promise.withResolvers<never>();
    const expiry = addAbortListener(controller.signal, () => expired.reject(controller.signal.reason));
    const deadlineMs = Math.min(timeoutMs, initTimeoutMs);
    const timer = setTimeout(() => controller.abort(new ListingFailure('TIMEOUT')), deadlineMs);

    try {
      if (!initialized) {
        const id = ++lastId;
        const initReply = await postJsonRpc(
          {
            id,
            method: 'initialize',
            params: {
              protocolVersion: supportedProtocolVersions[0],
              capabilities: {},
              clientInfo: MCP_GATEWAY_CLIENT_INFO,
            },
          },
          controller.signal,
          expired.promise,
          secrets,
        );
        const initMsg = parseResponseMessage(initReply, id, secrets);
        const result = initMsg['result'];
        const version = isRecord(result) ? result['protocolVersion'] : undefined;
        if (!isSupportedProtocol(version)) {
          throw new RemoteMcpError('SERVER_FAILED', 'MCP server negotiated an unsupported protocol version.');
        }
        const sessionId = initReply.headers['mcp-session-id'];
        sessionHeaders = {
          ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
          'MCP-Protocol-Version': version,
        };
        await postJsonRpc({ method: 'notifications/initialized' }, controller.signal, expired.promise, secrets);
        initialized = true;
      }
      await fetchToolsList(controller.signal, expired.promise, secrets);
      resetIdleTimer();
    } catch (error) {
      throw mapError(error, secrets);
    } finally {
      clearTimeout(timer);
      expiry[Symbol.dispose]();
      activeControllers.delete(controller);
    }
  }

  async function sendCancellation(requestId: number): Promise<void> {
    const cancelController = new AbortController();
    const timer = setTimeout(() => cancelController.abort(), MCP_CANCEL_NOTIFICATION_TIMEOUT_MS);
    try {
      const headers: Record<string, string> = {
        ...authHeaders,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...sessionHeaders,
      };
      const body = JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId, reason: 'Request timed out' },
      });
      await transport({
        url,
        headers,
        body,
        signal: cancelController.signal,
        maxBytes: MCP_ENVELOPE_OVERHEAD_BYTES,
      });
    } catch {
      // Best-effort cancellation notification; never mask CALL_TIMEOUT.
    } finally {
      clearTimeout(timer);
    }
  }

  function close(): void {
    if (closed) return;
    closed = true;
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    for (const controller of activeControllers) {
      controller.abort(new RemoteMcpError('SERVER_FAILED', 'MCP client closed.'));
    }
    activeControllers.clear();
    authHeaders = {};
    secretValues = [];
    sessionHeaders = {};
  }

  resetIdleTimer();

  return {
    async ensureInitialized(): Promise<void> {
      if (closed) throw new RemoteMcpError('SERVER_FAILED', 'MCP client is closed.');
      if (initialized && !toolsListStale) {
        resetIdleTimer();
        return;
      }
      if (!initPromise) {
        initPromise = runInitializeOrRefresh().finally(() => {
          initPromise = null;
        });
      }
      await initPromise;
    },

    getLiveDefinition(toolName: string): ToolDefinition | undefined {
      return liveDefinitions.get(toolName);
    },

    getListedTools(): readonly ListedToolInput[] {
      return listedTools;
    },

    async callTool(toolName: string, args: Record<string, unknown>): Promise<RemoteToolCallReply> {
      if (closed) throw new RemoteMcpError('SERVER_FAILED', 'MCP client is closed.');
      resetIdleTimer();

      const secrets = secretValues;
      const requestId = ++lastId;
      const controller = new AbortController();
      activeControllers.add(controller);
      const expired = Promise.withResolvers<never>();
      const expiry = addAbortListener(controller.signal, () => expired.reject(controller.signal.reason));
      let timedOut = false;
      const deadlineMs = Math.min(timeoutMs, callTimeoutMs);
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new ListingFailure('TIMEOUT'));
      }, deadlineMs);

      try {
        const reply = await postJsonRpc(
          { id: requestId, method: 'tools/call', params: { name: toolName, arguments: args } },
          controller.signal,
          expired.promise,
          secrets,
        );
        const message = parseResponseMessage(reply, requestId, secrets);
        const result = message['result'];
        if (!isRecord(result)) {
          throw new RemoteMcpError('SERVER_FAILED', 'Malformed MCP tools/call response.');
        }
        resetIdleTimer();
        return {
          isError: result['isError'] === true,
          content: result['content'] ?? [],
          ...('structuredContent' in result && result['structuredContent'] !== undefined
            ? { structuredContent: result['structuredContent'] }
            : {}),
        };
      } catch (error) {
        if (timedOut) {
          await sendCancellation(requestId);
          throw new RemoteMcpError('CALL_TIMEOUT', 'MCP tool call timed out.');
        }
        throw mapError(error, secrets);
      } finally {
        clearTimeout(timer);
        expiry[Symbol.dispose]();
        activeControllers.delete(controller);
      }
    },

    getLastUsedAt(): number {
      return lastUsedAt;
    },

    isClosed(): boolean {
      return closed;
    },

    close,
  };
}
