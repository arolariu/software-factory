import { expect, it } from 'vitest';
import { listRemoteTools, supportedProtocolVersions, type HttpReply, type HttpTransport } from './mcp-listing.js';

type SentRequest = Parameters<HttpTransport>[0];

const endpoint = { url: 'https://mcp.example/mcp', headers: { Authorization: 'Bearer secret-token' }, timeoutMs: 60_000 };
const reply = (status: number, body = '', headers: Record<string, string> = { 'content-type': 'application/json' }): HttpReply =>
  ({ status, headers, body });
const json = (message: unknown, headers: Record<string, string> = {}) =>
  reply(200, JSON.stringify(message), { 'content-type': 'application/json', ...headers });
const sse = (...messages: unknown[]) => reply(200, messages.map((message) => `event: message\ndata: ${JSON.stringify(message)}\n\n`)
  .join(''), { 'content-type': 'text/event-stream' });
const accepted = () => reply(202, '', {});
const initialize = (protocolVersion: string = supportedProtocolVersions[0]) =>
  json({ jsonrpc: '2.0', id: 1, result: { protocolVersion, capabilities: {} } });
const named = (count: number, from = 0) => Array.from({ length: count }, (_, index) => ({ name: `tool_${from + index}` }));
const page = (id: number, tools: unknown[], nextCursor?: string) =>
  json({ jsonrpc: '2.0', id, result: nextCursor === undefined ? { tools } : { tools, nextCursor } });
// Pages with ids from 2, one tool each, and each with a cursor to another page.
const cursorPages = (count: number) => Array.from({ length: count }, (_, index) => page(index + 2, named(1, index), `c${index + 2}`));

// Answers the requests with the replies, in order, and records them.
function scripted(replies: HttpReply[]) {
  const sent: SentRequest[] = [];
  const transport: HttpTransport = async (request) => {
    sent.push(request);
    const next = replies[sent.length - 1];
    if (!next) throw new Error(`No reply is scripted for request ${sent.length}.`);
    return next;
  };
  return { transport, sent };
}

// Answers like `scripted`, each reply `ms` later, unless the request's signal aborts first. Records requests as they arrive.
function slow(replies: HttpReply[], ms: number) {
  const { transport } = scripted(replies);
  const sent: SentRequest[] = [];
  const delayed: HttpTransport = (request) => new Promise((resolve, reject) => {
    sent.push(request);
    const abort = () => {
      clearTimeout(timer);
      reject(request.signal.reason);
    };
    const timer = setTimeout(() => {
      request.signal.removeEventListener('abort', abort);
      resolve(transport(request));
    }, ms);
    request.signal.addEventListener('abort', abort, { once: true });
  });
  return { transport: delayed, sent };
}

it('initializes, follows cursors and returns tools, with the session header from the second request on', async () => {
  const replies = [
    json({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: {} } }, { 'mcp-session-id': 's-1' }),
    accepted(),
    sse({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'get_issue' }], nextCursor: 'c2' } }),
    json({ jsonrpc: '2.0', id: 3, result: { tools: [{ name: 'search', annotations: { readOnlyHint: true } }] } }),
  ];
  const { transport, sent } = scripted(replies);
  expect(await listRemoteTools(endpoint, transport)).toEqual([{ name: 'get_issue' }, { name: 'search', annotations: { readOnlyHint: true } }]);
  expect(sent[2]?.headers).toMatchObject({ 'Mcp-Session-Id': 's-1', 'MCP-Protocol-Version': '2025-06-18' });
  expect(JSON.parse(sent[3]!.body).params).toEqual({ cursor: 'c2' });

  expect(sent.map(({ body }) => JSON.parse(body))).toEqual([
    {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'software-factory', version: '0.1.0' } },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/list', params: { cursor: 'c2' } },
  ]);
  const headers = { Authorization: 'Bearer secret-token', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  expect(sent.map((request) => request.headers)).toEqual([headers, ...Array(3).fill(
    { ...headers, 'Mcp-Session-Id': 's-1', 'MCP-Protocol-Version': '2025-06-18' })]);
  expect(sent.map(({ url, maxBytes }) => ({ url, maxBytes }))).toEqual(Array(4).fill({ url: endpoint.url, maxBytes: 1_048_576 }));
  expect(new Set(sent.map(({ signal }) => signal)).size).toBe(1);
  expect(sent[0]?.signal.aborted).toBe(false);
});

it.each([
  [reply(302), 'REDIRECT_REFUSED'], [reply(401), 'AUTH_FAILED'], [reply(403), 'AUTH_FAILED'], [reply(404), 'HTTP_ERROR'],
  [reply(500), 'HTTP_ERROR'],
  [json({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-01-01' } }), 'UNSUPPORTED_PROTOCOL'],
  [json({ jsonrpc: '2.0', id: 1, result: { capabilities: {} } }), 'UNSUPPORTED_PROTOCOL'],
  [json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'x' } }), 'SERVER_ERROR'],
  [reply(200, 'not json'), 'MALFORMED_RESPONSE'],
  [json({ jsonrpc: '2.0', id: 7, result: { protocolVersion: '2025-11-25' } }), 'MALFORMED_RESPONSE'],
  [json({ jsonrpc: '2.0', id: 1, method: 'roots/list' }), 'MALFORMED_RESPONSE'],
  [json({ jsonrpc: '2.0', id: 1, result: '2025-11-25' }), 'MALFORMED_RESPONSE'],
  [json([{ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-11-25' } }]), 'MALFORMED_RESPONSE'],
  [reply(200, JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-11-25' } }), { 'content-type': 'text/html' }),
    'MALFORMED_RESPONSE'],
  [reply(200, JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-11-25' } }), {}), 'MALFORMED_RESPONSE'],
  [sse({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'starting' } }), 'MALFORMED_RESPONSE'],
])('fails safely on %j', async (first, reason) => {
  await expect(listRemoteTools(endpoint, scripted([first]).transport)).rejects.toMatchObject({ reason });
});

it.each([
  { stage: 'the initialized notification is refused', replies: [reply(500)], reason: 'HTTP_ERROR' },
  { stage: 'a tools page redirects', replies: [accepted(), reply(307)], reason: 'REDIRECT_REFUSED' },
  { stage: 'a tools page needs other credentials', replies: [accepted(), reply(401)], reason: 'AUTH_FAILED' },
  { stage: 'tools/list fails', replies: [accepted(), json({ jsonrpc: '2.0', id: 2, error: { code: -32603, message: 'x' } })],
    reason: 'SERVER_ERROR' },
  { stage: 'result.tools is not an array', replies: [accepted(), json({ jsonrpc: '2.0', id: 2, result: { tools: { name: 'x' } } })],
    reason: 'MALFORMED_RESPONSE' },
  { stage: 'result.tools is missing', replies: [accepted(), json({ jsonrpc: '2.0', id: 2, result: {} })], reason: 'MALFORMED_RESPONSE' },
  { stage: 'a tools page answers another request', replies: [accepted(), page(3, [])], reason: 'MALFORMED_RESPONSE' },
])('fails safely when $stage', async ({ replies, reason }) => {
  await expect(listRemoteTools(endpoint, scripted([initialize(), ...replies]).transport)).rejects.toMatchObject({ reason });
});

it('stops at the page and tool bounds and at the deadline', async () => {
  const endless = scripted([initialize(), accepted(), ...cursorPages(11)]);
  await expect(listRemoteTools(endpoint, endless.transport)).rejects.toMatchObject({ reason: 'TOO_MANY_TOOLS' });
  // initialize, the notification and 10 pages: the 11th page is never requested.
  expect(endless.sent).toHaveLength(12);
  const tenPages = scripted([initialize(), accepted(), ...cursorPages(9), page(11, named(1, 9))]);
  expect(await listRemoteTools(endpoint, tenPages.transport)).toEqual(named(10));

  const tooMany = scripted([initialize(), accepted(), page(2, named(250), 'c'), page(3, named(251, 250))]);
  await expect(listRemoteTools(endpoint, tooMany.transport)).rejects.toMatchObject({ reason: 'TOO_MANY_TOOLS' });
  const fiveHundred = scripted([initialize(), accepted(), page(2, named(250), 'c'), page(3, named(250, 250))]);
  expect(await listRemoteTools(endpoint, fiveHundred.transport)).toEqual(named(500));

  await expect(listRemoteTools(endpoint, scripted([initialize(), accepted(), page(2, named(1), 'c')]).transport, { maxPages: 1 }))
    .rejects.toMatchObject({ reason: 'TOO_MANY_TOOLS' });
  await expect(listRemoteTools(endpoint, scripted([initialize(), accepted(), page(2, named(2))]).transport, { maxTools: 1 }))
    .rejects.toMatchObject({ reason: 'TOO_MANY_TOOLS' });

  const stalled: SentRequest[] = [];
  const never: HttpTransport = (request) => {
    stalled.push(request);
    return new Promise(() => {});
  };
  await expect(listRemoteTools(endpoint, never, { deadlineMs: 20 })).rejects.toMatchObject({ reason: 'TIMEOUT' });
  expect(stalled).toHaveLength(1);
  expect(stalled[0]?.signal.aborted).toBe(true);
});

it('gives the whole listing one deadline, the endpoint timeout when that is shorter', async () => {
  const started = performance.now();
  await expect(listRemoteTools({ ...endpoint, timeoutMs: 20 }, () => new Promise(() => {}))).rejects.toMatchObject({ reason: 'TIMEOUT' });
  expect(performance.now() - started).toBeLessThan(1_000);

  // Each request is answered in 15 ms, well inside a 60 ms deadline, but the 12 requests can't all fit in it. With a deadline per
  // request, the listing would read its 10 pages and fail with TOO_MANY_TOOLS instead.
  const { transport, sent } = slow([initialize(), accepted(), ...cursorPages(10)], 15);
  await expect(listRemoteTools(endpoint, transport, { deadlineMs: 60 })).rejects.toMatchObject({ reason: 'TIMEOUT' });
  expect(new Set(sent.map(({ signal }) => signal)).size).toBe(1);
  expect(sent[0]?.signal.aborted).toBe(true);
});

it.each(['\r\n', '\r', '\n'])('takes the first event whose JSON-RPC id matches, with %j line endings', async (newline) => {
  const notification = { jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'listing' } };
  const stream = [
    ': keep-alive', '',
    'event: message', 'id: 2', `data: ${JSON.stringify(notification)}`, '',
    'id: 9', 'retry: 1000', 'data: {"jsonrpc":"2.0","id":2,', 'data', 'data:"result":{"tools":[{"name":"first"}]}}', '',
    `data: ${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'second' }] } })}`, '', '',
  ].join(newline);
  const { transport } = scripted([initialize(), accepted(), reply(200, stream, { 'content-type': 'text/event-stream; charset=utf-8' })]);
  expect(await listRemoteTools(endpoint, transport)).toEqual([{ name: 'first' }]);
});

it('reads an event stream whose last event ends without a blank line', async () => {
  const stream = `data: ${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'only' }] } })}`;
  const { transport } = scripted([initialize(), accepted(), reply(200, stream, { 'content-type': 'text/event-stream' })]);
  expect(await listRemoteTools(endpoint, transport)).toEqual([{ name: 'only' }]);
});

// Ids are scoped to their sender, so a server's own request may reuse the id of the request it's answering.
it.each([
  { kind: 'a server request that reuses our id', first: { jsonrpc: '2.0', id: 2, method: 'roots/list' } },
  { kind: 'a message with our id but no result or error', first: { jsonrpc: '2.0', id: 2 } },
])('skips $kind, and takes the response that follows it', async ({ first }) => {
  const { transport } = scripted([initialize(), accepted(), sse(first, { jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'get_issue' }] } })]);
  expect(await listRemoteTools(endpoint, transport)).toEqual([{ name: 'get_issue' }]);
});

it('passes the listed tools through unchanged, for the store to check', async () => {
  const listed = [{ name: 'a', title: 'A', inputSchema: { type: 'object' }, extra: { nested: [1] } }, 'not a tool', null];
  const { transport } = scripted([initialize(), accepted(), page(2, listed)]);
  expect(await listRemoteTools(endpoint, transport)).toEqual(listed);
});

it.each(supportedProtocolVersions)('accepts protocol version %s and sends it back, with no session header when there is none',
  async (version) => {
    const { transport, sent } = scripted([initialize(version), accepted(), page(2, [])]);
    expect(await listRemoteTools(endpoint, transport)).toEqual([]);
    expect(sent[2]?.headers['MCP-Protocol-Version']).toBe(version);
    expect(sent[2]?.headers).not.toHaveProperty('Mcp-Session-Id');
  });
