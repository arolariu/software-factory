import { describe, expect, it, vi } from 'vitest';
import { ListingFailure, type HttpReply, type HttpTransport } from '../capabilities/mcp-listing.js';
import { toToolDefinition } from '../capabilities/tool-definitions.js';
import { createRemoteMcpClient, RemoteMcpError } from './remote-client.js';

interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  maxBytes: number;
}

const jsonReply = (payload: unknown, headers: Record<string, string> = {}, status = 200): HttpReply => ({
  status,
  headers: { 'content-type': 'application/json', ...headers },
  body: typeof payload === 'string' ? payload : JSON.stringify(payload),
});

const sseReply = (events: unknown[], headers: Record<string, string> = {}, status = 200): HttpReply => ({
  status,
  headers: { 'content-type': 'text/event-stream; charset=utf-8', ...headers },
  body: events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join(''),
});

function makeTransport(
  handler: (req: RecordedRequest, signal: AbortSignal) => Promise<HttpReply> | HttpReply,
) {
  const requests: RecordedRequest[] = [];
  const transport: HttpTransport = async ({ url, headers, body, signal, maxBytes }) => {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const rec: RecordedRequest = { url, headers, body: parsed, maxBytes };
    requests.push(rec);
    return await handler(rec, signal);
  };
  return { transport, requests };
}

describe('createRemoteMcpClient', () => {
  it('initializes over Streamable HTTP, lists paged tools, hashes definitions, and executes tools/call', async () => {
    const toolA = { name: 'search', description: 'Search docs', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } };
    const toolB = { name: 'fetch', description: 'Fetch doc', inputSchema: { type: 'object' } };

    const { transport, requests } = makeTransport((req) => {
      const method = req.body['method'];
      const id = req.body['id'];
      if (method === 'initialize') {
        return jsonReply({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-11-25' } }, { 'mcp-session-id': 'sid-99' });
      }
      if (method === 'notifications/initialized') {
        return { status: 202, headers: {}, body: '' };
      }
      if (method === 'tools/list') {
        const params = req.body['params'] as { cursor?: string } | undefined;
        if (!params?.cursor) {
          return jsonReply({ jsonrpc: '2.0', id, result: { tools: [toolA], nextCursor: 'p2' } });
        }
        return sseReply([
          { jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } },
          { jsonrpc: '2.0', id, result: { tools: [toolB] } },
        ]);
      }
      if (method === 'tools/call') {
        const params = req.body['params'] as { name: string; arguments: Record<string, unknown> };
        return jsonReply({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `found:${String(params.arguments['q'])}` }],
            structuredContent: { count: 1 },
          },
        });
      }
      throw new Error(`Unexpected method ${String(method)}`);
    });

    const client = createRemoteMcpClient({
      url: 'https://mcp.acme.example/mcp',
      headers: { Authorization: 'Bearer super_secret_42' },
      secretValues: ['super_secret_42'],
      timeoutMs: 30_000,
      transport,
    });

    // Deduplicates concurrent initialization calls.
    await Promise.all([client.ensureInitialized(), client.ensureInitialized()]);
    expect(requests.map((r) => r.body['method'])).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
      'tools/list',
    ]);
    expect(requests[0]!.headers['Authorization']).toBe('Bearer super_secret_42');
    expect(requests[2]!.headers['Mcp-Session-Id']).toBe('sid-99');
    expect(requests[2]!.headers['MCP-Protocol-Version']).toBe('2025-11-25');

    expect(client.getLiveDefinition('search')?.definitionHash).toBe(toToolDefinition(toolA).definitionHash);
    expect(client.getLiveDefinition('fetch')?.definitionHash).toBe(toToolDefinition(toolB).definitionHash);
    expect(client.getListedTools()).toEqual([toolA, toolB]);

    const res = await client.callTool('search', { q: 'hello' });
    expect(res).toEqual({
      isError: false,
      content: [{ type: 'text', text: 'found:hello' }],
      structuredContent: { count: 1 },
    });
    client.close();
  });

  it('handles tool_error (isError: true) and refreshes tools when SSE emits notifications/tools/list_changed', async () => {
    let listCount = 0;
    const { transport } = makeTransport((req) => {
      const method = req.body['method'];
      const id = req.body['id'];
      if (method === 'initialize') return jsonReply({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18' } });
      if (method === 'notifications/initialized') return { status: 204, headers: {}, body: '' };
      if (method === 'tools/list') {
        listCount++;
        return jsonReply({
          jsonrpc: '2.0',
          id,
          result: { tools: [{ name: 'ping', description: `v${listCount}`, inputSchema: {} }] },
        });
      }
      if (method === 'tools/call') {
        return sseReply([
          { jsonrpc: '2.0', method: 'notifications/tools/list_changed' },
          { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'bad input' }] } },
        ]);
      }
      throw new Error(`Unexpected ${String(method)}`);
    });

    const client = createRemoteMcpClient({
      url: 'https://mcp.acme.example/mcp',
      headers: {},
      secretValues: [],
      timeoutMs: 10_000,
      transport,
    });

    await client.ensureInitialized();
    expect(client.getLiveDefinition('ping')?.description).toBe('v1');
    const result = await client.callTool('ping', {});
    expect(result).toEqual({ isError: true, content: [{ type: 'text', text: 'bad input' }] });

    await client.ensureInitialized();
    expect(listCount).toBe(2);
    expect(client.getLiveDefinition('ping')?.description).toBe('v2');
    client.close();
  });

  it('refuses 302 redirects with REDIRECT_REFUSED and private addresses with PRIVATE_ADDRESS', async () => {
    const redirectClient = createRemoteMcpClient({
      url: 'https://mcp.acme.example/mcp',
      headers: {},
      secretValues: [],
      timeoutMs: 10_000,
      transport: async () => ({ status: 302, headers: { location: 'https://evil.example/' }, body: '' }),
    });
    await expect(redirectClient.ensureInitialized()).rejects.toMatchObject({
      name: 'RemoteMcpError',
      code: 'REDIRECT_REFUSED',
    });

    const privateClient = createRemoteMcpClient({
      url: 'https://mcp.acme.example/mcp',
      headers: {},
      secretValues: [],
      timeoutMs: 10_000,
      transport: async () => {
        throw new ListingFailure('PRIVATE_ADDRESS');
      },
    });
    await expect(privateClient.ensureInitialized()).rejects.toMatchObject({
      name: 'RemoteMcpError',
      code: 'PRIVATE_ADDRESS',
    });
  });

  it('maps 401/403 to SERVER_AUTH_FAILED and scrubs resolved secrets from HTTP 500 and JSON-RPC error messages', async () => {
    const authClient = createRemoteMcpClient({
      url: 'https://mcp.acme.example/mcp',
      headers: { Authorization: 'Bearer super_secret_42' },
      secretValues: ['super_secret_42'],
      timeoutMs: 10_000,
      transport: async () => ({ status: 401, headers: {}, body: 'Denied super_secret_42' }),
    });
    await expect(authClient.ensureInitialized()).rejects.toSatisfy((err: unknown) => {
      return err instanceof RemoteMcpError && err.code === 'SERVER_AUTH_FAILED' && !err.message.includes('super_secret_42');
    });

    const http500Client = createRemoteMcpClient({
      url: 'https://mcp.acme.example/mcp',
      headers: { Authorization: 'Bearer super_secret_42' },
      secretValues: ['super_secret_42'],
      timeoutMs: 10_000,
      transport: async () => ({ status: 500, headers: {}, body: 'Upstream crashed with super_secret_42!' }),
    });
    await expect(http500Client.ensureInitialized()).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof RemoteMcpError &&
        err.code === 'SERVER_FAILED' &&
        err.message.includes('[secret]') &&
        !err.message.includes('super_secret_42')
      );
    });

    const rpcErrClient = createRemoteMcpClient({
      url: 'https://mcp.acme.example/mcp',
      headers: { Authorization: 'Bearer super_secret_42' },
      secretValues: ['super_secret_42'],
      timeoutMs: 10_000,
      transport: async ({ body }) => {
        const parsed = JSON.parse(body) as { id?: number; method: string };
        if (parsed.method === 'initialize') return jsonReply({ jsonrpc: '2.0', id: parsed.id, result: { protocolVersion: '2025-11-25' } });
        if (parsed.method === 'notifications/initialized') return { status: 202, headers: {}, body: '' };
        if (parsed.method === 'tools/list') return jsonReply({ jsonrpc: '2.0', id: parsed.id, result: { tools: [{ name: 'run', inputSchema: {} }] } });
        return jsonReply({
          jsonrpc: '2.0',
          id: parsed.id,
          error: { code: -32000, message: 'Bad key super_secret_42 rejected' },
        });
      },
    });
    await rpcErrClient.ensureInitialized();
    await expect(rpcErrClient.callTool('run', {})).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof RemoteMcpError &&
        err.code === 'SERVER_FAILED' &&
        err.message.includes('[secret]') &&
        !err.message.includes('super_secret_42')
      );
    });
    rpcErrClient.close();
  });

  it('sends MCP notifications/cancelled on call timeout and throws CALL_TIMEOUT', async () => {
    let callRequestId: unknown;
    let cancelParams: unknown;
    const { transport } = makeTransport((req, signal) => {
      const method = req.body['method'];
      const id = req.body['id'];
      if (method === 'initialize') return jsonReply({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-11-25' } });
      if (method === 'notifications/initialized') return { status: 202, headers: {}, body: '' };
      if (method === 'tools/list') return jsonReply({ jsonrpc: '2.0', id, result: { tools: [{ name: 'slow', inputSchema: {} }] } });
      if (method === 'tools/call') {
        callRequestId = id;
        return new Promise<HttpReply>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new ListingFailure('TIMEOUT')));
        });
      }
      if (method === 'notifications/cancelled') {
        cancelParams = req.body['params'];
        return { status: 202, headers: {}, body: '' };
      }
      throw new Error(`Unexpected ${String(method)}`);
    });

    const client = createRemoteMcpClient({
      url: 'https://mcp.acme.example/mcp',
      headers: {},
      secretValues: [],
      timeoutMs: 30_000,
      callTimeoutMs: 40,
      transport,
    });
    await client.ensureInitialized();

    await expect(client.callTool('slow', {})).rejects.toMatchObject({
      name: 'RemoteMcpError',
      code: 'CALL_TIMEOUT',
    });
    expect(callRequestId).toBeTypeOf('number');
    expect(cancelParams).toMatchObject({ requestId: callRequestId });
    client.close();
  });

  it('maps RESPONSE_TOO_LARGE to RESULT_TOO_LARGE and rejects unsupported protocol or malformed responses', async () => {
    const oversizedClient = createRemoteMcpClient({
      url: 'https://mcp.acme.example/mcp',
      headers: {},
      secretValues: [],
      timeoutMs: 10_000,
      transport: async ({ body }) => {
        const parsed = JSON.parse(body) as { id?: number; method: string };
        if (parsed.method === 'initialize') return jsonReply({ jsonrpc: '2.0', id: parsed.id, result: { protocolVersion: '2025-11-25' } });
        if (parsed.method === 'notifications/initialized') return { status: 202, headers: {}, body: '' };
        if (parsed.method === 'tools/list') return jsonReply({ jsonrpc: '2.0', id: parsed.id, result: { tools: [{ name: 'big', inputSchema: {} }] } });
        throw new ListingFailure('RESPONSE_TOO_LARGE');
      },
    });
    await oversizedClient.ensureInitialized();
    await expect(oversizedClient.callTool('big', {})).rejects.toMatchObject({ code: 'RESULT_TOO_LARGE' });
    oversizedClient.close();

    const badProto = createRemoteMcpClient({
      url: 'https://mcp.acme.example/mcp',
      headers: {},
      secretValues: [],
      timeoutMs: 10_000,
      transport: async ({ body }) => {
        const parsed = JSON.parse(body) as { id?: number };
        return jsonReply({ jsonrpc: '2.0', id: parsed.id, result: { protocolVersion: '1999-01-01' } });
      },
    });
    await expect(badProto.ensureInitialized()).rejects.toMatchObject({ code: 'SERVER_FAILED' });

    const malformed = createRemoteMcpClient({
      url: 'https://mcp.acme.example/mcp',
      headers: {},
      secretValues: [],
      timeoutMs: 10_000,
      transport: async () => jsonReply('not-json'),
    });
    await expect(malformed.ensureInitialized()).rejects.toMatchObject({ code: 'SERVER_FAILED' });
  });

  it('evicts idle clients after idleTimeoutMs via onIdle callback', async () => {
    vi.useFakeTimers();
    try {
      const onIdle = vi.fn();
      const client = createRemoteMcpClient({
        url: 'https://mcp.acme.example/mcp',
        headers: {},
        secretValues: [],
        timeoutMs: 10_000,
        idleTimeoutMs: 600_000,
        onIdle,
        transport: async ({ body }) => {
          const parsed = JSON.parse(body) as { id?: number; method: string };
          if (parsed.method === 'initialize') return jsonReply({ jsonrpc: '2.0', id: parsed.id, result: { protocolVersion: '2025-11-25' } });
          if (parsed.method === 'notifications/initialized') return { status: 202, headers: {}, body: '' };
          return jsonReply({ jsonrpc: '2.0', id: parsed.id, result: { tools: [] } });
        },
      });
      await client.ensureInitialized();
      vi.advanceTimersByTime(599_999);
      expect(onIdle).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(onIdle).toHaveBeenCalledOnce();
      expect(client.isClosed()).toBe(true);
      await expect(client.ensureInitialized()).rejects.toMatchObject({ code: 'SERVER_FAILED' });
      await expect(client.callTool('x', {})).rejects.toMatchObject({ code: 'SERVER_FAILED' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles listing validation limits, oversized bodies, init timeouts, network errors, and close during in-flight call', async () => {
    // Init timeout -> SERVER_FAILED
    const initTimeout = createRemoteMcpClient({
      url: 'https://mcp.acme.example/mcp',
      headers: {},
      secretValues: [],
      timeoutMs: 10_000,
      initTimeoutMs: 25,
      transport: (_req) => new Promise(() => {}),
    });
    await expect(initTimeout.ensureInitialized()).rejects.toMatchObject({ code: 'SERVER_FAILED' });

    // ListingFailure variants & arbitrary Error scrubbing
    for (const [err, expectedCode] of [
      [new ListingFailure('REDIRECT_REFUSED'), 'REDIRECT_REFUSED'],
      [new ListingFailure('AUTH_FAILED'), 'SERVER_AUTH_FAILED'],
      [new ListingFailure('NETWORK_ERROR'), 'SERVER_FAILED'],
      [new Error('boom super_secret_42'), 'SERVER_FAILED'],
    ] as const) {
      const c = createRemoteMcpClient({
        url: 'https://mcp.acme.example/mcp',
        headers: {},
        secretValues: ['super_secret_42'],
        timeoutMs: 10_000,
        transport: async () => {
          throw err;
        },
      });
      await expect(c.ensureInitialized()).rejects.toSatisfy(
        (e: unknown) => e instanceof RemoteMcpError && e.code === expectedCode && !e.message.includes('super_secret_42'),
      );
    }

    // Oversized reply body returned by transport -> RESULT_TOO_LARGE
    const bigBody = createRemoteMcpClient({
      url: 'https://mcp.acme.example/mcp',
      headers: {},
      secretValues: [],
      timeoutMs: 10_000,
      maxResultBytes: 100,
      transport: async () => jsonReply('x'.repeat(70_000)),
    });
    await expect(bigBody.ensureInitialized()).rejects.toMatchObject({ code: 'RESULT_TOO_LARGE' });

    // tools/list edge cases: non-array tools, too many tools, invalid tool definition, duplicate tool, too many pages
    const makeListClient = (
      listResult: unknown,
      extra: { maxListedTools?: number; maxListingPages?: number } = {},
    ) => createRemoteMcpClient({
      url: 'https://mcp.acme.example/mcp',
      headers: {},
      secretValues: [],
      timeoutMs: 10_000,
      ...extra,
      transport: async ({ body }) => {
        const parsed = JSON.parse(body) as { id?: number; method: string };
        if (parsed.method === 'initialize') return jsonReply({ jsonrpc: '2.0', id: parsed.id, result: { protocolVersion: '2025-11-25' } });
        if (parsed.method === 'notifications/initialized') return { status: 202, headers: {}, body: '' };
        return jsonReply({ jsonrpc: '2.0', id: parsed.id, result: listResult });
      },
    });

    await expect(makeListClient({ tools: 'bad' }).ensureInitialized()).rejects.toMatchObject({ code: 'SERVER_FAILED' });
    await expect(makeListClient({ tools: [{ name: 'a' }, { name: 'b' }] }, { maxListedTools: 1 }).ensureInitialized())
      .rejects.toMatchObject({ code: 'SERVER_FAILED' });
    await expect(makeListClient({ tools: [{ name: 'bad name!' }] }).ensureInitialized())
      .rejects.toMatchObject({ code: 'SERVER_FAILED' });
    await expect(makeListClient({ tools: [{ name: 'dup' }, { name: 'dup' }] }).ensureInitialized())
      .rejects.toMatchObject({ code: 'SERVER_FAILED' });
    await expect(makeListClient({ tools: [{ name: 'a' }], nextCursor: 'next' }, { maxListingPages: 1 }).ensureInitialized())
      .rejects.toMatchObject({ code: 'SERVER_FAILED' });

    // Malformed tools/call result & close() aborting in-flight call & swallowed cancellation failure
    let releaseCall: (() => void) | undefined;
    const closeClient = createRemoteMcpClient({
      url: 'https://mcp.acme.example/mcp',
      headers: {},
      secretValues: [],
      timeoutMs: 10_000,
      callTimeoutMs: 40,
      transport: async ({ body, signal }) => {
        const parsed = JSON.parse(body) as { id?: number; method: string; params?: { name?: string } };
        if (parsed.method === 'initialize') {
          return {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
            body: `data:${JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { protocolVersion: '2025-11-25' } })}\n\n`,
          };
        }
        if (parsed.method === 'notifications/initialized') return { status: 202, headers: {}, body: '' };
        if (parsed.method === 'tools/list') return jsonReply({ jsonrpc: '2.0', id: parsed.id, result: { tools: [{ name: 't' }] } });
        if (parsed.method === 'notifications/cancelled') throw new Error('cancel network down');
        if (parsed.params?.name === 'bad') return jsonReply({ jsonrpc: '2.0', id: parsed.id, result: 'not-object' });
        if (parsed.params?.name === 'empty-err') return { status: 502, headers: {}, body: '' };
        if (parsed.params?.name === 'no-ct') return { status: 200, headers: {}, body: '{}' };
        if (parsed.params?.name === 'rpc-no-msg') return jsonReply({ jsonrpc: '2.0', id: parsed.id, error: { code: -1 } });
        if (parsed.params?.name === 'no-content') return jsonReply({ jsonrpc: '2.0', id: parsed.id, result: {} });
        if (parsed.params?.name === 'hang') {
          return new Promise<HttpReply>((_res, rej) => {
            releaseCall = () => rej(new Error('aborted'));
            signal.addEventListener('abort', () => rej(new Error('aborted')));
          });
        }
        return jsonReply({ jsonrpc: '2.0', id: parsed.id, result: { content: [] } });
      },
    });
    await closeClient.ensureInitialized();
    await expect(closeClient.callTool('bad', {})).rejects.toMatchObject({ code: 'SERVER_FAILED' });
    await expect(closeClient.callTool('empty-err', {})).rejects.toMatchObject({ code: 'SERVER_FAILED' });
    await expect(closeClient.callTool('no-ct', {})).rejects.toMatchObject({ code: 'SERVER_FAILED' });
    await expect(closeClient.callTool('rpc-no-msg', {})).rejects.toMatchObject({ code: 'SERVER_FAILED' });
    expect(await closeClient.callTool('no-content', {})).toEqual({ isError: false, content: [] });
    await expect(closeClient.callTool('hang', {})).rejects.toMatchObject({ code: 'CALL_TIMEOUT' });

    const inFlight = closeClient.callTool('hang', {});
    await vi.waitFor(() => expect(releaseCall).toBeDefined());
    closeClient.close();
    closeClient.close(); // idempotent
    await expect(inFlight).rejects.toMatchObject({ code: 'SERVER_FAILED' });
  });

  it('scrubs secrets straddling the 300-char HTTP error detail boundary before slicing', async () => {
    const straddlingBody = `${'e'.repeat(290)}super_secret_42 trailing`;
    const client1 = createRemoteMcpClient({
      url: 'https://mcp.acme.example/mcp',
      headers: { Authorization: 'Bearer super_secret_42' },
      secretValues: ['super_secret_42'],
      timeoutMs: 10_000,
      transport: async () => ({ status: 500, headers: {}, body: straddlingBody }),
    });
    await expect(client1.ensureInitialized()).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof RemoteMcpError &&
        err.code === 'SERVER_FAILED' &&
        err.message.includes('[secret]') &&
        !err.message.includes('super_secret_42') &&
        !err.message.includes('super_secr')
      );
    });
    client1.close();

    const lateStraddlingBody = `${'e'.repeat(296)}super_secret_42`;
    const client2 = createRemoteMcpClient({
      url: 'https://mcp.acme.example/mcp',
      headers: { Authorization: 'Bearer super_secret_42' },
      secretValues: ['super_secret_42'],
      timeoutMs: 10_000,
      transport: async () => ({ status: 500, headers: {}, body: lateStraddlingBody }),
    });
    await expect(client2.ensureInitialized()).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof RemoteMcpError &&
        err.code === 'SERVER_FAILED' &&
        !err.message.includes('super_secret_42') &&
        !err.message.includes('super_')
      );
    });
    client2.close();
  });

  it('scrubs in-flight errors and does not re-arm the idle timer when close() runs on the same turn', async () => {
    // 1. In-flight initialize rejects with a secret and close() runs synchronously before catch resumes.
    const initDeferred = Promise.withResolvers<HttpReply>();
    const initClient = createRemoteMcpClient({
      url: 'https://mcp.acme.example/mcp',
      headers: { Authorization: 'Bearer super_secret_42' },
      secretValues: ['super_secret_42'],
      timeoutMs: 10_000,
      transport: () => initDeferred.promise,
    });
    const initPending = initClient.ensureInitialized();
    initDeferred.reject(new Error('Init failed with super_secret_42'));
    initClient.close();
    await expect(initPending).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof RemoteMcpError &&
        err.code === 'SERVER_FAILED' &&
        err.message.includes('[secret]') &&
        !err.message.includes('super_secret_42')
      );
    });

    // 2. In-flight callTool rejects with a secret and close() runs on the same turn.
    const callRejectDeferred = Promise.withResolvers<HttpReply>();
    const rejectClient = createRemoteMcpClient({
      url: 'https://mcp.acme.example/mcp',
      headers: { Authorization: 'Bearer super_secret_42' },
      secretValues: ['super_secret_42'],
      timeoutMs: 10_000,
      transport: ({ body }) => {
        const parsed = JSON.parse(body) as { id?: number; method: string };
        if (parsed.method === 'initialize') return Promise.resolve(jsonReply({ jsonrpc: '2.0', id: parsed.id, result: { protocolVersion: '2025-11-25' } }));
        if (parsed.method === 'notifications/initialized') return Promise.resolve({ status: 202, headers: {}, body: '' });
        if (parsed.method === 'tools/list') return Promise.resolve(jsonReply({ jsonrpc: '2.0', id: parsed.id, result: { tools: [{ name: 'run', inputSchema: {} }] } }));
        return callRejectDeferred.promise;
      },
    });
    await rejectClient.ensureInitialized();
    const callRejectPending = rejectClient.callTool('run', {});
    callRejectDeferred.reject(new Error('Call failed with super_secret_42'));
    rejectClient.close();
    await expect(callRejectPending).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof RemoteMcpError &&
        err.code === 'SERVER_FAILED' &&
        err.message.includes('[secret]') &&
        !err.message.includes('super_secret_42')
      );
    });

    // 3. In-flight callTool resolves and close() runs on the same turn: idle timer must not re-arm.
    vi.useFakeTimers();
    try {
      const onIdle = vi.fn();
      let callId: number | undefined;
      const callResolveDeferred = Promise.withResolvers<HttpReply>();
      const resolveClient = createRemoteMcpClient({
        url: 'https://mcp.acme.example/mcp',
        headers: {},
        secretValues: [],
        timeoutMs: 10_000,
        idleTimeoutMs: 1_000,
        onIdle,
        transport: ({ body }) => {
          const parsed = JSON.parse(body) as { id?: number; method: string };
          if (parsed.method === 'initialize') return Promise.resolve(jsonReply({ jsonrpc: '2.0', id: parsed.id, result: { protocolVersion: '2025-11-25' } }));
          if (parsed.method === 'notifications/initialized') return Promise.resolve({ status: 202, headers: {}, body: '' });
          if (parsed.method === 'tools/list') return Promise.resolve(jsonReply({ jsonrpc: '2.0', id: parsed.id, result: { tools: [{ name: 'run', inputSchema: {} }] } }));
          callId = parsed.id;
          return callResolveDeferred.promise;
        },
      });
      await resolveClient.ensureInitialized();
      const callResolvePending = resolveClient.callTool('run', {});
      callResolveDeferred.resolve(jsonReply({ jsonrpc: '2.0', id: callId, result: { content: [] } }));
      resolveClient.close();
      await expect(callResolvePending).resolves.toEqual({ isError: false, content: [] });
      vi.advanceTimersByTime(5_000);
      expect(onIdle).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps callTool timeout with Math.min(timeoutMs, callTimeoutMs) matching initialization', async () => {
    const { transport } = makeTransport((req, signal) => {
      const method = req.body['method'];
      const id = req.body['id'];
      if (method === 'initialize') return jsonReply({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-11-25' } });
      if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        return { status: 202, headers: {}, body: '' };
      }
      if (method === 'tools/list') return jsonReply({ jsonrpc: '2.0', id, result: { tools: [{ name: 'slow', inputSchema: {} }] } });
      if (method === 'tools/call') {
        return new Promise<HttpReply>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new ListingFailure('TIMEOUT')));
        });
      }
      throw new Error(`Unexpected ${String(method)}`);
    });

    const client = createRemoteMcpClient({
      url: 'https://mcp.acme.example/mcp',
      headers: {},
      secretValues: [],
      timeoutMs: 35,
      callTimeoutMs: 60_000,
      transport,
    });
    await client.ensureInitialized();

    const started = Date.now();
    await expect(client.callTool('slow', {})).rejects.toMatchObject({
      name: 'RemoteMcpError',
      code: 'CALL_TIMEOUT',
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    client.close();
  });
});
