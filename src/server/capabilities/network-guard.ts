import * as dns from 'node:dns';
import * as https from 'node:https';
import { BlockList, isIP, type IPVersion, type LookupFunction } from 'node:net';
import { ListingFailure, type HttpReply, type HttpTransport } from './mcp-listing.js';

// Unspecified, private, shared, loopback, link-local, documentation, benchmarking, NAT64, discard, unique-local, multicast and
// reserved ranges.
const blockedSubnets: Record<IPVersion, [string, number][]> = {
  ipv4: [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
    ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4],
    ['240.0.0.0', 4],
  ],
  ipv6: [['::', 128], ['::1', 128], ['64:ff9b::', 96], ['100::', 64], ['2001:db8::', 32], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]],
};
// A BlockList checks an IPv4-mapped IPv6 address, such as ::ffff:10.0.0.1 or ::ffff:a00:1, against the IPv4 ranges.
const blocked = new BlockList();
for (const family of ['ipv4', 'ipv6'] as const) {
  for (const [network, prefix] of blockedSubnets[family]) blocked.addSubnet(network, prefix, family);
}

export function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  return version !== 0 && !blocked.check(address, version === 4 ? 'ipv4' : 'ipv6');
}

export function createGuardedTransport(deps: {
  request?: typeof https.request;
  lookup?: typeof dns.lookup;
  isAllowed?: (address: string) => boolean;
} = {}): HttpTransport {
  const { request = https.request, lookup = dns.lookup, isAllowed = isPublicAddress } = deps;

  // Node calls this to resolve a host name. The name is refused if any of its addresses isn't allowed, and Node only gets
  // addresses that were checked, so the address it connects to is one of them.
  const guardedLookup: LookupFunction = (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) callback(error, '');
      else if (!addresses.every(({ address }) => isAllowed(address))) callback(new ListingFailure('PRIVATE_ADDRESS'), '');
      else if (options.all) callback(null, addresses);
      else if (addresses[0]) callback(null, addresses[0].address, addresses[0].family);
      else callback(new ListingFailure('NETWORK_ERROR'), '');
    });
  };

  return async ({ url, headers, body, signal, maxBytes }) => {
    const target = URL.parse(url);
    if (target?.protocol !== 'https:') throw new ListingFailure('UNSUPPORTED_PROTOCOL');
    // Node connects to an IP-literal host without a lookup, so it's checked here.
    const host = target.hostname.replace(/^\[(.*)\]$/, '$1');
    if (isIP(host) !== 0 && !isAllowed(host)) throw new ListingFailure('PRIVATE_ADDRESS');
    return new Promise<HttpReply>((resolve, reject) => {
      const fail = (error: unknown) =>
        reject(error instanceof ListingFailure ? error : new ListingFailure(signal.aborted ? 'TIMEOUT' : 'NETWORK_ERROR'));
      // With an agent of its own, the request never reuses a pooled socket that another caller opened without the guarded lookup.
      const options: https.RequestOptions & { autoSelectFamily: boolean } = {
        method: 'POST', headers, signal, autoSelectFamily: false, lookup: guardedLookup, agent: false,
      };
      // Node never follows a redirect: a 3xx reply comes back as it is.
      const outgoing = request(target, options, (response) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes <= maxBytes) {
            chunks.push(chunk);
          } else {
            fail(new ListingFailure('RESPONSE_TOO_LARGE'));
            outgoing.destroy();
          }
        });
        response.on('error', fail);
        response.on('end', () => resolve({
          status: response.statusCode ?? 0,
          // Node gives a repeated set-cookie header as an array.
          headers: Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name, [value].flat().join(', ')])),
          body: Buffer.concat(chunks).toString('utf8'),
        }));
      });
      outgoing.on('error', fail);
      outgoing.end(body);
    });
  };
}
