import * as dns from 'node:dns';
import * as https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { recordNetworkGuardBlock } from '../../telemetry/domain.js';
import { logEvent } from '../../telemetry/logger.js';
import { BLOCKED_IP_SUBNETS, GUARDED_HTTPS_PROTOCOL } from './constants.js';

/** Normalized HTTP response returned by a {@link HttpTransport}, with lowercase header names. */
export interface HttpReply {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** Outbound `POST` transport contract enforced by the SSRF network guard and remote MCP clients. */
export type HttpTransport = (request: {
  url: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
  maxBytes: number;
}) => Promise<HttpReply>;

/** Machine-readable failure reason codes raised during guarded remote MCP HTTP transport and tool listing. */
export type ListingReason =
  | 'PRIVATE_ADDRESS'
  | 'REDIRECT_REFUSED'
  | 'AUTH_FAILED'
  | 'HTTP_ERROR'
  | 'TIMEOUT'
  | 'RESPONSE_TOO_LARGE'
  | 'MALFORMED_RESPONSE'
  | 'UNSUPPORTED_PROTOCOL'
  | 'SERVER_ERROR'
  | 'TOO_MANY_TOOLS'
  | 'NETWORK_ERROR';

/** Structured failure thrown when a guarded outbound HTTP call or MCP listing violates transport invariants. */
export class ListingFailure extends Error {
  readonly reason: ListingReason;

  constructor(reason: ListingReason) {
    super(`The MCP tool listing failed: ${reason}.`);
    this.reason = reason;
  }
}

/** Optional transport overrides for unit-testing {@link createGuardedTransport} without live DNS or TLS sockets. */
export interface GuardedTransportDeps {
  readonly request?: typeof https.request;
  readonly lookup?: typeof dns.lookup;
  readonly isAllowed?: (address: string) => boolean;
}

const blocked = new BlockList();
for (const family of ['ipv4', 'ipv6'] as const) {
  for (const [network, prefix] of BLOCKED_IP_SUBNETS[family]) {
    blocked.addSubnet(network, prefix, family);
  }
}

/**
 * Returns `true` only when `address` is a syntactically valid IPv4/IPv6 literal (including any IPv6 zone suffix)
 * outside all private, loopback, link-local, NAT64, Teredo, 6to4, multicast, and reserved CIDR ranges.
 */
export function isPublicAddress(address: string): boolean {
  const bare = address.replace(/%.*/s, '');
  const version = isIP(bare);
  return version !== 0 && isIP(address) === version && !blocked.check(bare, version === 4 ? 'ipv4' : 'ipv6');
}

/**
 * Creates an HTTPS-only `POST` {@link HttpTransport} that validates IP literals and all DNS-resolved addresses
 * against {@link isPublicAddress} before opening an unpooled socket, refuses redirects, and caps response bytes.
 */
export function createGuardedTransport(deps: GuardedTransportDeps = {}): HttpTransport {
  const { request = https.request, lookup = dns.lookup, isAllowed = isPublicAddress } = deps;

  const recordBlocked = (reason: 'PRIVATE_ADDRESS' | 'UNSUPPORTED_PROTOCOL') => {
    recordNetworkGuardBlock(reason);
    logEvent('warn', 'MCP_NETWORK_GUARD_BLOCKED', { 'reason.code': reason });
  };

  const guardedLookup: LookupFunction = (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) callback(error, '');
      else if (!addresses.every(({ address }) => isAllowed(address))) {
        recordBlocked('PRIVATE_ADDRESS');
        callback(new ListingFailure('PRIVATE_ADDRESS'), '');
      } else if (options.all) callback(null, addresses);
      else if (addresses[0]) callback(null, addresses[0].address, addresses[0].family);
      else callback(new ListingFailure('NETWORK_ERROR'), '');
    });
  };

  return async ({ url, headers, body, signal, maxBytes }) => {
    const target = URL.parse(url);
    if (target?.protocol !== GUARDED_HTTPS_PROTOCOL) {
      recordBlocked('UNSUPPORTED_PROTOCOL');
      throw new ListingFailure('UNSUPPORTED_PROTOCOL');
    }
    const host = target.hostname.replace(/^\[(.*)\]$/, '$1');
    if (isIP(host) !== 0 && !isAllowed(host)) {
      recordBlocked('PRIVATE_ADDRESS');
      throw new ListingFailure('PRIVATE_ADDRESS');
    }
    return new Promise<HttpReply>((resolve, reject) => {
      const fail = (error: unknown) =>
        reject(error instanceof ListingFailure ? error : new ListingFailure(signal.aborted ? 'TIMEOUT' : 'NETWORK_ERROR'));
      const options: https.RequestOptions & { autoSelectFamily: boolean } = {
        method: 'POST',
        headers,
        signal,
        autoSelectFamily: false,
        lookup: guardedLookup,
        agent: false,
      };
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
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: Object.fromEntries(
              Object.entries(response.headers).map(([name, value]) => [name, [value].flat().join(', ')]),
            ),
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      });
      outgoing.on('error', fail);
      outgoing.end(body);
    });
  };
}
