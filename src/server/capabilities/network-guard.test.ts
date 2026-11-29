import type * as dns from 'node:dns';
import { once } from 'node:events';
import * as http from 'node:http';
import type * as https from 'node:https';
import { isIP, type AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import type { HttpTransport } from './mcp-listing.js';
import { createGuardedTransport, isPublicAddress } from './network-guard.js';

type LookupCallback = (error: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void;

// Resolves the names in the table, as dns.lookup does with `all: true`, and fails as it does for any other name.
const fakeLookup = (table: Record<string, string[]>) =>
  vi.fn((hostname: string, _options: dns.LookupOptions, callback: LookupCallback) => process.nextTick(() => {
    const addresses = table[hostname];
    if (addresses) callback(null, addresses.map((address) => ({ address, family: isIP(address) })));
    else callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' }), '');
  })) as unknown as typeof dns.lookup;

// Sends the transport's https:// URL to the local plain-HTTP server, with every option the transport chose.
const overHttp = () => vi.fn((url: URL, options: https.RequestOptions, callback: (response: http.IncomingMessage) => void) => {
  const target = new URL(url);
  target.protocol = 'http:';
  return http.request(target, options, callback);
});
const asRequest = (request: ReturnType<typeof overHttp>) => request as unknown as typeof https.request;

const request = (url: string, maxBytes = 1_048_576, signal = new AbortController().signal): Parameters<HttpTransport>[0] => ({
  url, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret-token' }, body: '{"jsonrpc":"2.0"}', signal, maxBytes,
});

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  }));
});

// Listens on 127.0.0.1 and gives the port.
async function serve(handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

it.each([
  '10.0.0.1', '127.0.0.1', '169.254.169.254', '::1', 'fe80::1', '::ffff:192.168.1.1', '100.64.0.1', 'fd00::1',
  '::7f00:1', '::10.0.0.5', '::169.254.169.254', '::ffff:0:7f00:1', '64:ff9b:1::a00:5', '2002:a00:5::1', '2001::1', 'fec0::1',
  // libuv cuts the first address short at its zone index, and BlockList took what it couldn't parse as unblocked.
  '0000:0000:0000:0000:0000:ffff:192.168.100.100%1', '0000:0000:0000:0000:0000:0000:127.0.0.1%1',
])('blocks %s', (address) => expect(isPublicAddress(address)).toBe(false));
it.each(['8.8.8.8', '::ffff:8.8.8.8', '2606:4700:4700::1111'])('allows %s', (address) => expect(isPublicAddress(address)).toBe(true));

it.each([
  '0.0.0.0', '0.255.255.255', '10.0.0.0', '10.255.255.255', '100.64.0.0', '100.127.255.255', '127.0.0.0', '127.255.255.255',
  '169.254.0.0', '169.254.255.255', '172.16.0.0', '172.31.255.255', '192.0.0.0', '192.0.0.255', '192.0.2.0', '192.0.2.255',
  '192.168.0.0', '192.168.255.255', '198.18.0.0', '198.19.255.255', '198.51.100.0', '198.51.100.255', '203.0.113.0', '203.0.113.255',
  '224.0.0.0', '239.255.255.255', '240.0.0.0', '255.255.255.255',
  '::', '::ffff:ffff', '::ffff:0:0:0', '::ffff:0:ffff:ffff', '64:ff9b::', '64:ff9b::ffff:ffff', '64:ff9b:1::',
  '64:ff9b:1:ffff:ffff:ffff:ffff:ffff', '100::', '100::ffff:ffff:ffff:ffff', '2001::', '2001:0:ffff:ffff:ffff:ffff:ffff:ffff',
  '2001:db8::', '2001:db8:ffff:ffff:ffff:ffff:ffff:ffff', '2002::', '2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'fc00::',
  'fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'fe80::', 'febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'fec0::',
  'feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'ff00::', 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'fe80::1%eth0', '::ffff:7f00:1',
  '::FFFF:10.0.0.1', '0:0:0:0:0:ffff:a9fe:a9fe',
])('blocks %s, at the edge of a blocked range or written another way', (address) => expect(isPublicAddress(address)).toBe(false));

it.each([
  '1.0.0.1', '9.255.255.255', '11.0.0.0', '100.63.255.255', '100.128.0.0', '126.255.255.255', '128.0.0.0', '169.253.255.255',
  '169.255.0.0', '172.15.255.255', '172.32.0.0', '191.255.255.255', '192.0.1.0', '192.0.3.0', '192.167.255.255', '192.169.0.0',
  '198.17.255.255', '198.20.0.0', '198.51.99.255', '198.51.101.0', '203.0.112.255', '203.0.114.0', '223.255.255.255',
  '2001:db7:ffff:ffff:ffff:ffff:ffff:ffff', '2001:db9::', '2003::1', '::ffff:808:808', '2606:4700:4700::1111%eth0',
])('allows %s, just outside the blocked ranges', (address) => expect(isPublicAddress(address)).toBe(true));

// A zone index only follows an IPv6 address, and is never empty.
it.each(['mcp.example', '', '[::1]', '127.1', '1.2.3.4.5', '8.8.8.8%eth0', '2606:4700:4700::1111%', '%eth0'])(
  'does not take %j, which is not an IP address, as public', (address) => expect(isPublicAddress(address)).toBe(false));

it('refuses private resolutions, IP literals and plain HTTP before connecting', async () => {
  const lookup = fakeLookup({ 'mcp.example': ['93.184.216.34', '10.0.0.5'] });
  const transport = createGuardedTransport({ lookup });
  await expect(transport(request('https://mcp.example/mcp'))).rejects.toMatchObject({ reason: 'PRIVATE_ADDRESS' });
  await expect(transport(request('https://127.0.0.1/mcp'))).rejects.toMatchObject({ reason: 'PRIVATE_ADDRESS' });
  await expect(transport(request('http://mcp.example/mcp'))).rejects.toMatchObject({ reason: 'UNSUPPORTED_PROTOCOL' });
  expect(lookup).toHaveBeenCalledExactlyOnceWith('mcp.example', expect.objectContaining({ all: true }), expect.any(Function));
});

it.each([
  ['https://127.0.0.1/mcp', 'PRIVATE_ADDRESS'], ['https://[::1]:8443/mcp', 'PRIVATE_ADDRESS'],
  ['https://[::ffff:127.0.0.1]/mcp', 'PRIVATE_ADDRESS'], ['https://2130706433/mcp', 'PRIVATE_ADDRESS'],
  ['https://169.254.169.254/latest/meta-data/', 'PRIVATE_ADDRESS'], ['https://[fd12:3456::1]/mcp', 'PRIVATE_ADDRESS'],
  ['https://[::127.0.0.1]/mcp', 'PRIVATE_ADDRESS'],
  ['http://mcp.example/mcp', 'UNSUPPORTED_PROTOCOL'], ['ftp://mcp.example/mcp', 'UNSUPPORTED_PROTOCOL'],
  ['not a URL', 'UNSUPPORTED_PROTOCOL'],
])('refuses %s with %s, even with an injected request, which it never calls', async (url, reason) => {
  const injected = vi.fn();
  const lookup = fakeLookup({ 'mcp.example': ['93.184.216.34'] });
  const transport = createGuardedTransport({ request: injected as unknown as typeof https.request, lookup });
  await expect(transport(request(url))).rejects.toMatchObject({ reason });
  expect(injected).not.toHaveBeenCalled();
  expect(lookup).not.toHaveBeenCalled();
});

it('refuses a server on localhost or the local network, as a desktop instance would list it', async () => {
  const lookup = fakeLookup({ localhost: ['127.0.0.1'], 'nas.local': ['192.168.1.20'] });
  const transport = createGuardedTransport({ lookup });
  await expect(transport(request('https://localhost:8443/mcp'))).rejects.toMatchObject({ reason: 'PRIVATE_ADDRESS' });
  await expect(transport(request('https://nas.local/mcp'))).rejects.toMatchObject({ reason: 'PRIVATE_ADDRESS' });
  expect(lookup).toHaveBeenCalledTimes(2);
});

it('refuses a name that resolves to an IPv4-compatible form of a loopback address', async () => {
  const lookup = fakeLookup({ 'compat.example': ['::7f00:1'] });
  await expect(createGuardedTransport({ lookup })(request('https://compat.example/mcp'))).rejects.toMatchObject({ reason: 'PRIVATE_ADDRESS' });
  expect(lookup).toHaveBeenCalledOnce();
});

it('posts through the injected request, never follows redirects and caps the response size', async () => {
  const received: { method: string | undefined; url: string | undefined; headers: http.IncomingHttpHeaders; body: string }[] = [];
  const port = await serve((incoming, response) => {
    let body = '';
    incoming.setEncoding('utf8');
    incoming.on('data', (chunk: string) => { body += chunk; });
    incoming.on('end', () => {
      received.push({ method: incoming.method, url: incoming.url, headers: incoming.headers, body });
      if (incoming.url === '/redirect') response.writeHead(302, { Location: '/mcp' }).end();
      else if (incoming.url === '/large') response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end('é'.repeat(6));
      else response.writeHead(200, { 'Content-Type': 'application/json', 'X-Reply': 'yes', 'Set-Cookie': ['a=1', 'b=2'] }).end('{"ok":true}');
    });
  });
  const lookup = fakeLookup({ 'mcp.test': ['127.0.0.1'] });
  const injected = overHttp();
  const transport = createGuardedTransport({ request: asRequest(injected), lookup, isAllowed: () => true });

  const reply = await transport(request(`https://mcp.test:${port}/mcp`));
  expect(reply).toMatchObject({
    status: 200, body: '{"ok":true}', headers: { 'content-type': 'application/json', 'x-reply': 'yes', 'set-cookie': 'a=1, b=2' },
  });
  expect(Object.keys(reply.headers).filter((name) => name !== name.toLowerCase())).toEqual([]);
  expect(received).toEqual([{
    method: 'POST', url: '/mcp', body: '{"jsonrpc":"2.0"}',
    headers: expect.objectContaining({ 'content-type': 'application/json', authorization: 'Bearer secret-token' }),
  }]);
  const [url, options] = injected.mock.calls[0]!;
  expect(url.href).toBe(`https://mcp.test:${port}/mcp`);
  expect(options).toMatchObject({ method: 'POST', autoSelectFamily: false, agent: false, lookup: expect.any(Function) });
  expect(lookup).toHaveBeenCalledExactlyOnceWith('mcp.test', expect.objectContaining({ all: true }), expect.any(Function));

  expect(await transport(request(`https://mcp.test:${port}/redirect`))).toMatchObject({ status: 302, headers: { location: '/mcp' } });
  expect(received).toHaveLength(2);

  // Six characters, twelve bytes.
  await expect(transport(request(`https://mcp.test:${port}/large`, 11))).rejects.toMatchObject({ reason: 'RESPONSE_TOO_LARGE' });
  expect(await transport(request(`https://mcp.test:${port}/large`, 12))).toMatchObject({ status: 200, body: 'éééééé' });

  // An allowed IP literal is connected to as it is, with no lookup.
  const lookups = vi.mocked(lookup).mock.calls.length;
  expect(await transport(request(`https://127.0.0.1:${port}/mcp`))).toMatchObject({ status: 200 });
  expect(lookup).toHaveBeenCalledTimes(lookups);
});

it('answers Node’s lookup in the form it asked for, after checking every address', async () => {
  const port = await serve((_, response) => response.end());
  const injected = overHttp();
  const lookup = fakeLookup({ 'mcp.test': ['127.0.0.1', '::1'], 'mixed.test': ['127.0.0.1', '10.0.0.5'], 'empty.test': [] });
  const transport = createGuardedTransport({ request: asRequest(injected), lookup, isAllowed: (address) => address !== '10.0.0.5' });
  // Node asks for one address, and gets the first.
  expect(await transport(request(`https://mcp.test:${port}/mcp`))).toMatchObject({ status: 200 });

  const guarded = injected.mock.calls[0]![1].lookup!;
  const answer = (hostname: string, options: dns.LookupOptions) => new Promise((resolve) => {
    guarded(hostname, options, (error, address, family) => resolve({ error, address, family }));
  });
  expect(await answer('mcp.test', {})).toEqual({ error: null, address: '127.0.0.1', family: 4 });
  expect(await answer('mcp.test', { all: true }))
    .toEqual({ error: null, address: [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }] });
  expect(await answer('mixed.test', {})).toMatchObject({ error: { reason: 'PRIVATE_ADDRESS' } });
  expect(await answer('mixed.test', { all: true })).toMatchObject({ error: { reason: 'PRIVATE_ADDRESS' } });
  expect(await answer('empty.test', {})).toMatchObject({ error: { reason: 'NETWORK_ERROR' } });
  expect(await answer('unknown.test', {})).toMatchObject({ error: { code: 'ENOTFOUND' } });
});

it('maps DNS, TLS and socket errors to NETWORK_ERROR, and an abort to TIMEOUT', async () => {
  const arrived = Promise.withResolvers<void>();
  const port = await serve((incoming, response) => {
    if (incoming.url === '/hang-up') incoming.socket.destroy();
    else if (incoming.url === '/cut') response.writeHead(200, { 'Content-Length': '100' }).write('partial', () => response.destroy());
    else arrived.resolve();
  });
  const lookup = fakeLookup({ 'mcp.test': ['127.0.0.1'] });
  const transport = createGuardedTransport({ request: asRequest(overHttp()), lookup, isAllowed: () => true });
  await expect(transport(request('https://unknown.test/mcp'))).rejects.toMatchObject({ reason: 'NETWORK_ERROR' });
  // Node's own https.request reaches the plain-HTTP server through the fake lookup, and the TLS handshake fails.
  const tlsLookup = fakeLookup({ 'mcp.test': ['127.0.0.1'] });
  await expect(createGuardedTransport({ lookup: tlsLookup, isAllowed: () => true })(request(`https://mcp.test:${port}/mcp`)))
    .rejects.toMatchObject({ reason: 'NETWORK_ERROR' });
  expect(tlsLookup).toHaveBeenCalledOnce();
  await expect(transport(request(`https://mcp.test:${port}/hang-up`))).rejects.toMatchObject({ reason: 'NETWORK_ERROR' });
  await expect(transport(request(`https://mcp.test:${port}/cut`))).rejects.toMatchObject({ reason: 'NETWORK_ERROR' });

  const deadline = new AbortController();
  const stalled = transport(request(`https://mcp.test:${port}/stall`, 1_048_576, deadline.signal));
  await arrived.promise;
  deadline.abort();
  await expect(stalled).rejects.toMatchObject({ reason: 'TIMEOUT' });
  await expect(transport(request(`https://mcp.test:${port}/mcp`, 1_048_576, AbortSignal.abort()))).rejects.toMatchObject({ reason: 'TIMEOUT' });
});
