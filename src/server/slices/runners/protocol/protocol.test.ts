import SQLite from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migrate } from '../../../core/persistence/migrations.js';
import { createRunStore } from '../../../persistence/run-store.js';
import { createActivityEventBus } from '../../../runs/activity/bus.js';
import { createActivityIngest } from '../../../runs/activity/ingest.js';
import {
  createByocActivityIngestHandler,
  decodePairingTicket,
  encodePairingTicket,
  HEARTBEAT_INTERVAL_SECS,
  jsonRpcError,
  jsonRpcLeaseNotCurrentError,
  jsonRpcNotification,
  jsonRpcRequest,
  jsonRpcResult,
  leaseNotCurrentErrorData,
  MAX_BLOB_CHUNK_BYTES,
  MAX_FRAME_BYTES,
  ONLINE_WINDOW_MS,
  PAIRING_TICKET_MAX_BYTES,
  PAIRING_TICKET_PREFIX,
  PAIRING_TTL_MS,
  parseJsonRpcMessage,
  parseLeaseOfferResult,
  parseOkResult,
  PROTOCOL_VERSION,
  RPC_INVALID_PAIRING,
  RPC_INVALID_PARAMS,
  RPC_INVALID_REQUEST,
  RPC_LEASE_NOT_CURRENT,
  RPC_METHOD_NOT_FOUND,
  RPC_PARSE_ERROR,
  RPC_RUNNER_MISMATCH,
  RPC_UNSUPPORTED_PROTOCOL,
  RUNNER_CAPABILITIES,
  sanitizeRunnerName,
  sanitizeVersion,
  SessionActivityBatchParamsSchema,
  type LeaseNotCurrentDetail,
  type LeaseOfferParams,
  type PairingTicketPayload,
} from './protocol.js';

describe('protocol constants', () => {
  it('exports exact wire constants and JSON-RPC error codes', () => {
    expect(PAIRING_TICKET_PREFIX).toBe('sf-pair-1.');
    expect(PAIRING_TICKET_MAX_BYTES).toBe(4096);
    expect(PAIRING_TTL_MS).toBe(600_000);
    expect(PROTOCOL_VERSION).toBe(1);
    expect(HEARTBEAT_INTERVAL_SECS).toBe(30);
    expect(ONLINE_WINDOW_MS).toBe(180_000);
    expect(MAX_FRAME_BYTES).toBe(1024 * 1024);
    expect(MAX_BLOB_CHUNK_BYTES).toBe(256 * 1024);
    expect(RUNNER_CAPABILITIES).toEqual(['sessions.v1', 'mcp.shim.v1']);

    expect(RPC_PARSE_ERROR).toBe(-32700);
    expect(RPC_INVALID_REQUEST).toBe(-32600);
    expect(RPC_METHOD_NOT_FOUND).toBe(-32601);
    expect(RPC_INVALID_PARAMS).toBe(-32602);
    expect(RPC_INVALID_PAIRING).toBe(-32001);
    expect(RPC_RUNNER_MISMATCH).toBe(-32002);
    expect(RPC_UNSUPPORTED_PROTOCOL).toBe(-32004);
    expect(RPC_LEASE_NOT_CURRENT).toBe(-32010);
  });
});

describe('pairing ticket encode/decode', () => {
  const basePayload: PairingTicketPayload = {
    v: 1,
    gateway: {
      id: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      direct: ['127.0.0.1:41234'],
      relay: 'https://relay.example.com',
    },
    secret: 'abcdefghijklmnopqrstuvwxyz0123456789_-ABCDE',
    instanceName: 'Software Factory',
  };

  it('round-trips a full ticket using sf-pair-1.<base64url-nopad>', () => {
    const ticket = encodePairingTicket(basePayload);
    expect(ticket.startsWith(PAIRING_TICKET_PREFIX)).toBe(true);
    const encoded = ticket.slice(PAIRING_TICKET_PREFIX.length);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(encoded.includes('=')).toBe(false);
    expect(Buffer.byteLength(ticket, 'utf8')).toBeLessThanOrEqual(PAIRING_TICKET_MAX_BYTES);

    const decoded = decodePairingTicket(ticket);
    expect(decoded).toEqual(basePayload);
  });

  it('supports relay-only (empty direct) and direct-only (relay: null) tickets without instanceName', () => {
    const relayOnly: PairingTicketPayload = {
      v: 1,
      gateway: { id: 'endpoint-1', direct: [], relay: 'https://relay.example.com' },
      secret: 'secret-token',
    };
    expect(decodePairingTicket(encodePairingTicket(relayOnly))).toEqual(relayOnly);

    const directOnly: PairingTicketPayload = {
      v: 1,
      gateway: { id: 'endpoint-1', direct: ['192.168.1.10:41234'], relay: null },
      secret: 'secret-token',
    };
    expect(decodePairingTicket(encodePairingTicket(directOnly))).toEqual(directOnly);
  });

  it('rejects empty direct when relay is null on both encode and decode', () => {
    const unreachable: PairingTicketPayload = {
      v: 1,
      gateway: { id: 'endpoint-1', direct: [], relay: null },
      secret: 'secret-token',
    };
    expect(() => encodePairingTicket(unreachable)).toThrow();

    const forged = `${PAIRING_TICKET_PREFIX}${Buffer.from(JSON.stringify(unreachable), 'utf8').toString('base64url')}`;
    expect(() => decodePairingTicket(forged)).toThrow();
  });

  it('rejects tickets exceeding 4096 bytes on encode and decode', () => {
    const oversized: PairingTicketPayload = {
      ...basePayload,
      instanceName: 'x'.repeat(3500),
    };
    expect(() => encodePairingTicket(oversized)).toThrow();

    const rawOversized = `${PAIRING_TICKET_PREFIX}${'a'.repeat(PAIRING_TICKET_MAX_BYTES)}`;
    expect(() => decodePairingTicket(rawOversized)).toThrow();
  });

  it('rejects invalid version, empty secret, empty gateway.id, bad prefix, bad base64url, and bad JSON', () => {
    expect(() => encodePairingTicket({ ...basePayload, v: 2 as unknown as 1 })).toThrow();
    expect(() => encodePairingTicket({ ...basePayload, secret: '' })).toThrow();
    expect(() => encodePairingTicket({ ...basePayload, secret: '   ' })).toThrow();
    expect(() => encodePairingTicket({ ...basePayload, gateway: { ...basePayload.gateway, id: '' } })).toThrow();
    expect(() => encodePairingTicket({ ...basePayload, gateway: { ...basePayload.gateway, id: '   ' } })).toThrow();
    expect(() => encodePairingTicket({ ...basePayload, gateway: { ...basePayload.gateway, direct: ['   '] } })).toThrow();
    expect(() => encodePairingTicket({ ...basePayload, gateway: { ...basePayload.gateway, relay: '   ' } })).toThrow();

    expect(() => decodePairingTicket('')).toThrow();
    expect(() => decodePairingTicket('sf-pair-2.abc')).toThrow();
    expect(() => decodePairingTicket(PAIRING_TICKET_PREFIX)).toThrow();
    // Padding '=' or standard base64 chars '+' '/' must be rejected
    expect(() => decodePairingTicket(`${PAIRING_TICKET_PREFIX}abc=`)).toThrow();
    expect(() => decodePairingTicket(`${PAIRING_TICKET_PREFIX}abc+def`)).toThrow();
    // Invalid base64url length (mod 4 === 1)
    expect(() => decodePairingTicket(`${PAIRING_TICKET_PREFIX}a`)).toThrow();
    // Invalid UTF-8 bytes
    expect(() => decodePairingTicket(`${PAIRING_TICKET_PREFIX}${Buffer.from([0xff, 0xfe]).toString('base64url')}`)).toThrow();
    // Non-JSON payload
    expect(() => decodePairingTicket(`${PAIRING_TICKET_PREFIX}${Buffer.from('not-json', 'utf8').toString('base64url')}`)).toThrow();
    // Wrong version in decoded JSON
    const badVersion = { ...basePayload, v: 2 };
    expect(() => decodePairingTicket(`${PAIRING_TICKET_PREFIX}${Buffer.from(JSON.stringify(badVersion), 'utf8').toString('base64url')}`)).toThrow();
    // Empty secret in decoded JSON
    const emptySecret = { ...basePayload, secret: '' };
    expect(() => decodePairingTicket(`${PAIRING_TICKET_PREFIX}${Buffer.from(JSON.stringify(emptySecret), 'utf8').toString('base64url')}`)).toThrow();
    // Extra unknown field in decoded JSON
    const withExtra = { ...basePayload, extra: 'nope' };
    expect(() => decodePairingTicket(`${PAIRING_TICKET_PREFIX}${Buffer.from(JSON.stringify(withExtra), 'utf8').toString('base64url')}`)).toThrow();
  });
});

describe('sanitizeRunnerName and sanitizeVersion', () => {
  it('strips control, zero-width, and bidi characters and normalizes whitespace', () => {
    expect(sanitizeRunnerName('  my\u200B-work\u202Estation\u0007  \t box  ')).toBe('my-workstation box');
    expect(sanitizeRunnerName('\uFEFFbuild\u00ADbox\u{E0001} 1')).toBe('buildbox 1');
    expect(sanitizeVersion('  \u200B0.1.0\u202E\n\r\u0000  ')).toBe('0.1.0');
  });

  it('rejects empty results and strings exceeding 64 characters', () => {
    expect(() => sanitizeRunnerName('')).toThrow();
    expect(() => sanitizeRunnerName('   \u200B\u202E\u0000\u001f\u007f  ')).toThrow();
    expect(() => sanitizeRunnerName('a'.repeat(65))).toThrow();
    expect(sanitizeRunnerName('a'.repeat(64))).toBe('a'.repeat(64));

    expect(() => sanitizeVersion('')).toThrow();
    expect(() => sanitizeVersion('\uFEFF\u200B\u0000  ')).toThrow();
    expect(() => sanitizeVersion('1'.repeat(65))).toThrow();
    expect(sanitizeVersion('1'.repeat(64))).toBe('1'.repeat(64));
  });
});

describe('parseJsonRpcMessage', () => {
  it('accepts valid pair.claim, hello, heartbeat, and runner.unpair requests', () => {
    const claim = parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'pair.claim',
      params: {
        secret: 's3cr3t',
        runnerName: '  my\u200B-runner  ',
        platform: 'windows',
        arch: 'x64',
        version: '0.1.0\u202E',
        protocolVersions: [1],
      },
    }));
    expect(claim).toEqual({
      kind: 'request',
      id: 1,
      method: 'pair.claim',
      params: {
        secret: 's3cr3t',
        runnerName: 'my-runner',
        platform: 'windows',
        arch: 'x64',
        version: '0.1.0',
        protocolVersions: [1],
      },
    });

    const hello = parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 'req-2',
      method: 'hello',
      params: {
        runnerId: '11111111-2222-4333-8444-555555555555',
        runnerName: 'work-mac',
        version: '0.2.0',
        platform: 'macos',
        arch: 'arm64',
        protocolVersions: [1, 2],
        capacity: 4,
      },
    }));
    expect(hello).toEqual({
      kind: 'request',
      id: 'req-2',
      method: 'hello',
      params: {
        runnerId: '11111111-2222-4333-8444-555555555555',
        runnerName: 'work-mac',
        version: '0.2.0',
        platform: 'macos',
        arch: 'arm64',
        protocolVersions: [1, 2],
        capacity: 4,
      },
    });

    const helloNoName = parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'hello',
      params: {
        runnerId: '11111111-2222-4333-8444-555555555555',
        version: '0.2.0',
        platform: 'linux',
        arch: 'x64',
        protocolVersions: [1],
        capacity: 0,
      },
    }));
    expect(helloNoName).toEqual({
      kind: 'request',
      id: 3,
      method: 'hello',
      params: {
        runnerId: '11111111-2222-4333-8444-555555555555',
        version: '0.2.0',
        platform: 'linux',
        arch: 'x64',
        protocolVersions: [1],
        capacity: 0,
      },
    });

    const helloEmptyRunnerId = parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 'req-empty-id',
      method: 'hello',
      params: {
        runnerId: '',
        version: '0.2.0',
        platform: 'linux',
        arch: 'x64',
        protocolVersions: [1],
        capacity: 1,
      },
    }));
    expect(helloEmptyRunnerId).toEqual({
      kind: 'request',
      id: 'req-empty-id',
      method: 'hello',
      params: {
        runnerId: '',
        version: '0.2.0',
        platform: 'linux',
        arch: 'x64',
        protocolVersions: [1],
        capacity: 1,
      },
    });

    const heartbeat = parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'heartbeat',
      params: { capacity: 4, runningSessions: 2, parkedSessions: 1, path: 'direct' },
    }));
    expect(heartbeat).toEqual({
      kind: 'request',
      id: 4,
      method: 'heartbeat',
      params: { capacity: 4, runningSessions: 2, parkedSessions: 1, path: 'direct' },
    });

    const minimalHeartbeat = parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 5,
      method: 'heartbeat',
      params: { capacity: 2, path: null },
    }));
    expect(minimalHeartbeat).toEqual({
      kind: 'request',
      id: 5,
      method: 'heartbeat',
      params: { capacity: 2, path: null },
    });

    const unpair = parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 6,
      method: 'runner.unpair',
      params: { runnerId: '11111111-2222-4333-8444-555555555555' },
    }));
    expect(unpair).toEqual({
      kind: 'request',
      id: 6,
      method: 'runner.unpair',
      params: { runnerId: '11111111-2222-4333-8444-555555555555' },
    });
  });

  it('returns -32700 on invalid JSON', () => {
    expect(parseJsonRpcMessage('{not json')).toMatchObject({
      kind: 'error',
      id: null,
      code: RPC_PARSE_ERROR,
    });
  });

  it('returns -32600 on non-object, non-2.0, missing/invalid id, missing method, or extra envelope keys', () => {
    expect(parseJsonRpcMessage('[]')).toMatchObject({ kind: 'error', id: null, code: RPC_INVALID_REQUEST });
    expect(parseJsonRpcMessage('null')).toMatchObject({ kind: 'error', id: null, code: RPC_INVALID_REQUEST });
    expect(parseJsonRpcMessage(JSON.stringify({ jsonrpc: '1.0', id: 1, method: 'heartbeat', params: { capacity: 1 } }))).toMatchObject({
      kind: 'error',
      id: 1,
      code: RPC_INVALID_REQUEST,
    });
    expect(parseJsonRpcMessage(JSON.stringify({ jsonrpc: '2.0', method: 'heartbeat', params: { capacity: 1 } }))).toMatchObject({
      kind: 'error',
      id: null,
      code: RPC_INVALID_REQUEST,
    });
    expect(parseJsonRpcMessage(JSON.stringify({ jsonrpc: '2.0', id: null, method: 'heartbeat', params: { capacity: 1 } }))).toMatchObject({
      kind: 'error',
      id: null,
      code: RPC_INVALID_REQUEST,
    });
    expect(parseJsonRpcMessage(JSON.stringify({ jsonrpc: '2.0', id: 1.5, method: 'heartbeat', params: { capacity: 1 } }))).toMatchObject({
      kind: 'error',
      id: null,
      code: RPC_INVALID_REQUEST,
    });
    expect(parseJsonRpcMessage(JSON.stringify({ jsonrpc: '2.0', id: 1, params: {} }))).toMatchObject({
      kind: 'error',
      id: 1,
      code: RPC_INVALID_REQUEST,
    });
    expect(parseJsonRpcMessage(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'heartbeat', params: { capacity: 1 }, extra: true }))).toMatchObject({
      kind: 'error',
      id: 1,
      code: RPC_INVALID_REQUEST,
    });
  });

  it('returns -32601 on unknown method', () => {
    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 9,
      method: 'unknown.method',
      params: {},
    }))).toMatchObject({
      kind: 'error',
      id: 9,
      code: RPC_METHOD_NOT_FOUND,
    });
  });

  it('returns -32602 on non-canonical arch/platform, bad bounds, extra param fields, or empty-after-sanitize strings', () => {
    // Non-canonical arch "x86_64"
    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 10,
      method: 'pair.claim',
      params: {
        secret: 'abc',
        runnerName: 'box',
        platform: 'linux',
        arch: 'x86_64',
        version: '0.1.0',
        protocolVersions: [1],
      },
    }))).toMatchObject({ kind: 'error', id: 10, code: RPC_INVALID_PARAMS });

    // Empty runnerName after stripping hidden chars
    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 11,
      method: 'pair.claim',
      params: {
        secret: 'abc',
        runnerName: '\u200B\u202E',
        platform: 'linux',
        arch: 'x64',
        version: '0.1.0',
        protocolVersions: [1],
      },
    }))).toMatchObject({ kind: 'error', id: 11, code: RPC_INVALID_PARAMS });

    // Whitespace-only secret
    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 12,
      method: 'pair.claim',
      params: {
        secret: '   ',
        runnerName: 'box',
        platform: 'linux',
        arch: 'x64',
        version: '0.1.0',
        protocolVersions: [1],
      },
    }))).toMatchObject({ kind: 'error', id: 12, code: RPC_INVALID_PARAMS });

    // Invalid hello capacity (negative / float) and invalid hello runnerName after sanitization
    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 13,
      method: 'hello',
      params: {
        runnerId: 'r1',
        version: '0.1.0',
        platform: 'linux',
        arch: 'x64',
        protocolVersions: [1],
        capacity: -1,
      },
    }))).toMatchObject({ kind: 'error', id: 13, code: RPC_INVALID_PARAMS });

    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 14,
      method: 'hello',
      params: {
        runnerId: 'r1',
        runnerName: '\u200B',
        version: '0.1.0',
        platform: 'linux',
        arch: 'x64',
        protocolVersions: [1],
        capacity: 1,
      },
    }))).toMatchObject({ kind: 'error', id: 14, code: RPC_INVALID_PARAMS });

    // Invalid heartbeat (negative runningSessions or unknown path)
    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 15,
      method: 'heartbeat',
      params: { capacity: 1, runningSessions: -2 },
    }))).toMatchObject({ kind: 'error', id: 15, code: RPC_INVALID_PARAMS });

    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 16,
      method: 'heartbeat',
      params: { capacity: 1, path: 'tunnel' },
    }))).toMatchObject({ kind: 'error', id: 16, code: RPC_INVALID_PARAMS });

    // Invalid runner.unpair (empty runnerId or extra key)
    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 17,
      method: 'runner.unpair',
      params: { runnerId: '' },
    }))).toMatchObject({ kind: 'error', id: 17, code: RPC_INVALID_PARAMS });

    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 18,
      method: 'runner.unpair',
      params: { runnerId: 'r1', extra: true },
    }))).toMatchObject({ kind: 'error', id: 18, code: RPC_INVALID_PARAMS });
  });
});

describe('JSON-RPC response and notification serializers', () => {
  it('serializes jsonRpcResult and jsonRpcError with and without data', () => {
    expect(JSON.parse(jsonRpcResult(1, { protocolVersion: 1, pairingState: 'paired', heartbeatIntervalSecs: 30 }))).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: 1, pairingState: 'paired', heartbeatIntervalSecs: 30 },
    });

    expect(JSON.parse(jsonRpcError(null, RPC_PARSE_ERROR, 'Parse error'))).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    });

    expect(JSON.parse(jsonRpcError(2, RPC_UNSUPPORTED_PROTOCOL, 'Unsupported protocol', { code: 'UNSUPPORTED_PROTOCOL' }))).toEqual({
      jsonrpc: '2.0',
      id: 2,
      error: { code: -32004, message: 'Unsupported protocol', data: { code: 'UNSUPPORTED_PROTOCOL' } },
    });
  });

  it('serializes pairing.updated with exact key "state" (never "pairingState") and runner.unpaired', () => {
    const pairedLine = jsonRpcNotification('pairing.updated', { state: 'paired' });
    expect(pairedLine).toContain('"state":"paired"');
    expect(pairedLine).not.toContain('pairingState');
    expect(JSON.parse(pairedLine)).toEqual({
      jsonrpc: '2.0',
      method: 'pairing.updated',
      params: { state: 'paired' },
    });

    const unpairedLine = jsonRpcNotification('runner.unpaired', { runnerId: '11111111-2222-4333-8444-555555555555' });
    expect(JSON.parse(unpairedLine)).toEqual({
      jsonrpc: '2.0',
      method: 'runner.unpaired',
      params: { runnerId: '11111111-2222-4333-8444-555555555555' },
    });
  });

  it('encodes -32010 LEASE_NOT_CURRENT errors for all detail variants', () => {
    const details: LeaseNotCurrentDetail[] = ['LAPSED', 'REVOKED', 'MOVED', 'EPOCH_STALE'];
    for (const detail of details) {
      expect(leaseNotCurrentErrorData(detail)).toEqual({ code: 'LEASE_NOT_CURRENT', detail });
      const line = jsonRpcLeaseNotCurrentError('req-lease', detail, 'Lease is stale');
      expect(JSON.parse(line)).toEqual({
        jsonrpc: '2.0',
        id: 'req-lease',
        error: {
          code: -32010,
          message: 'Lease is stale',
          data: { code: 'LEASE_NOT_CURRENT', detail },
        },
      });
    }
  });

  it('serializes factory->runner session requests and notifications', () => {
    const offerParams: LeaseOfferParams = {
      leaseId: 'lease-1',
      epoch: 3,
      runId: 'run-1',
      sessionId: 'sess-1',
      role: 'implementer',
      passKind: 'implement',
      repoUrl: 'https://github.com/org/repo.git',
      defaultBranch: 'main',
      branchName: 'sf/run-1',
      baseSha: 'a'.repeat(40),
      expectedHeadSha: null,
      headMustExist: false,
      allowedWritePrefixes: ['src/', 'docs/'],
      model: 'claude-sonnet-5',
      reasoningEffort: 'medium',
      instructions: 'Follow repo rules',
      prompt: 'Implement task 3',
      loadoutDigest: 'b'.repeat(64),
      author: { name: 'Software Factory', email: 'factory@example.com' },
      commitMessage: 'feat: implement task 3',
      pushBranch: true,
      timeoutSecs: 1800,
    };
    expect(JSON.parse(jsonRpcRequest(10, 'lease.offer', offerParams))).toEqual({
      jsonrpc: '2.0',
      id: 10,
      method: 'lease.offer',
      params: offerParams,
    });

    expect(JSON.parse(jsonRpcRequest(11, 'lease.revoke', { leaseId: 'lease-1', epoch: 3, reason: 'OWNER_CANCELED' }))).toEqual({
      jsonrpc: '2.0',
      id: 11,
      method: 'lease.revoke',
      params: { leaseId: 'lease-1', epoch: 3, reason: 'OWNER_CANCELED' },
    });

    expect(JSON.parse(jsonRpcRequest('q-1', 'question.answer', {
      leaseId: 'lease-1',
      epoch: 3,
      sessionId: 'sess-1',
      questionId: 'question-1',
      answer: 'Use SQLite',
    }))).toEqual({
      jsonrpc: '2.0',
      id: 'q-1',
      method: 'question.answer',
      params: {
        leaseId: 'lease-1',
        epoch: 3,
        sessionId: 'sess-1',
        questionId: 'question-1',
        answer: 'Use SQLite',
      },
    });

    expect(JSON.parse(jsonRpcNotification('token.rotated', { kind: 'copilot' }))).toEqual({
      jsonrpc: '2.0',
      method: 'token.rotated',
      params: { kind: 'copilot' },
    });

    expect(JSON.parse(jsonRpcNotification('gateway.relay_updated', { relay: 'https://relay.example.com' }))).toEqual({
      jsonrpc: '2.0',
      method: 'gateway.relay_updated',
      params: { relay: 'https://relay.example.com' },
    });

    expect(JSON.parse(jsonRpcNotification('gateway.relay_updated', { relay: null }))).toEqual({
      jsonrpc: '2.0',
      method: 'gateway.relay_updated',
      params: { relay: null },
    });
  });
});

describe('extended handshake, runner->factory session RPCs, responses, and frame bounds', () => {
  const sha = 'a'.repeat(64);
  const gitSha = 'b'.repeat(40);

  it('parses extended hello and heartbeat fields', () => {
    const hello = parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 20,
      method: 'hello',
      params: {
        runnerId: 'runner-1',
        runnerName: 'dev-box',
        version: '0.2.0',
        platform: 'linux',
        arch: 'x64',
        protocolVersions: [1],
        capacity: 4,
        capabilities: ['sessions.v1', 'mcp.shim.v1'],
        engineAvailable: true,
        heldSessions: [
          { leaseId: 'lease-1', epoch: 2, sessionId: 'sess-1', state: 'running', lastAckedSeq: 12 },
        ],
      },
    }));
    expect(hello).toEqual({
      kind: 'request',
      id: 20,
      method: 'hello',
      params: {
        runnerId: 'runner-1',
        runnerName: 'dev-box',
        version: '0.2.0',
        platform: 'linux',
        arch: 'x64',
        protocolVersions: [1],
        capacity: 4,
        capabilities: ['sessions.v1', 'mcp.shim.v1'],
        engineAvailable: true,
        heldSessions: [
          { leaseId: 'lease-1', epoch: 2, sessionId: 'sess-1', state: 'running', lastAckedSeq: 12 },
        ],
      },
    });

    const hb = parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 21,
      method: 'heartbeat',
      params: { capacity: 4, runningSessions: 1, parkedSessions: 0, path: 'relay', engineAvailable: false },
    }));
    expect(hb).toEqual({
      kind: 'request',
      id: 21,
      method: 'heartbeat',
      params: { capacity: 4, runningSessions: 1, parkedSessions: 0, path: 'relay', engineAvailable: false },
    });
  });

  it('parses all 9 runner->factory session RPC requests', () => {
    const cases = [
      {
        method: 'loadout.get',
        params: { leaseId: 'lease-1', epoch: 1, loadoutDigest: sha },
      },
      {
        method: 'blob.get',
        params: { leaseId: 'lease-1', epoch: 1, sha256: sha, offset: 0, length: MAX_BLOB_CHUNK_BYTES },
      },
      {
        method: 'token.get',
        params: {
          leaseId: 'lease-1',
          epoch: 1,
          sessionId: 'sess-1',
          kind: 'repository',
          purpose: 'push',
          branch: 'sf/run-1',
          headSha: gitSha,
        },
      },
      {
        method: 'session.state',
        params: {
          leaseId: 'lease-1',
          epoch: 1,
          sessionId: 'sess-1',
          state: 'failed',
          headSha: gitSha,
          baseSha: gitSha,
          resultSha: gitSha,
          errorCode: 'WORKSPACE_DIVERGED',
          errorCategory: 'git',
          errorNote: 'Head moved',
          exitCode: 1,
        },
      },
      {
        method: 'session.events',
        params: {
          leaseId: 'lease-1',
          epoch: 1,
          sessionId: 'sess-1',
          events: [
            { seq: 1, kind: 'status', payload: { message: 'Pulling image' }, occurredAt: '2026-12-14T10:00:00Z' },
            {
              seq: 2,
              kind: 'tool_start',
              payload: { toolCallId: 'tc-1', toolName: 'view' },
              occurredAt: '2026-12-14T10:00:01Z',
              sdkType: 'tool.execution_start',
              eventId: 'ev-1',
              parentEventId: 'sub-1',
            },
          ],
        },
      },
      {
        method: 'usage.report',
        params: {
          leaseId: 'lease-1',
          epoch: 1,
          sessionId: 'sess-1',
          aiCredits: 1.25,
          premiumRequests: 3,
          source: 'sdk',
        },
      },
      {
        method: 'tool.call',
        params: {
          leaseId: 'lease-1',
          epoch: 1,
          sessionId: 'sess-1',
          callId: 'call-1',
          tool: 'github__list_issues',
          arguments: { state: 'open', limit: 10 },
        },
      },
      {
        method: 'question.ask',
        params: {
          leaseId: 'lease-1',
          epoch: 1,
          sessionId: 'sess-1',
          questionId: 'q-1',
          question: 'Which storage backend?',
          choices: ['SQLite', 'Postgres'],
        },
      },
      {
        method: 'git.pushed',
        params: {
          leaseId: 'lease-1',
          epoch: 1,
          sessionId: 'sess-1',
          branch: 'sf/run-1',
          baseSha: gitSha,
          headSha: gitSha,
          changedFiles: [{ path: 'src/index.ts', status: 'M' }],
        },
      },
    ] as const;

    cases.forEach((tc, idx) => {
      const parsed = parseJsonRpcMessage(JSON.stringify({
        jsonrpc: '2.0',
        id: 100 + idx,
        method: tc.method,
        params: tc.params,
      }));
      expect(parsed).toEqual({
        kind: 'request',
        id: 100 + idx,
        method: tc.method,
        params: tc.params,
      });
    });
  });

  it('rejects unknown fields, invalid bounds, and > 1 MiB frames', () => {
    // Unknown field on new session RPC
    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 201,
      method: 'loadout.get',
      params: { leaseId: 'lease-1', epoch: 1, loadoutDigest: sha, unknownField: true },
    }))).toMatchObject({ kind: 'error', id: 201, code: RPC_INVALID_PARAMS });

    // blob.get chunk > 256 KiB or length 0
    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 202,
      method: 'blob.get',
      params: { leaseId: 'lease-1', epoch: 1, sha256: sha, offset: 0, length: MAX_BLOB_CHUNK_BYTES + 1 },
    }))).toMatchObject({ kind: 'error', id: 202, code: RPC_INVALID_PARAMS });

    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 203,
      method: 'blob.get',
      params: { leaseId: 'lease-1', epoch: 1, sha256: sha, offset: 0, length: 0 },
    }))).toMatchObject({ kind: 'error', id: 203, code: RPC_INVALID_PARAMS });

    // Invalid token.get kind and usage.report source
    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 204,
      method: 'token.get',
      params: { leaseId: 'lease-1', epoch: 1, sessionId: 'sess-1', kind: 'vault' },
    }))).toMatchObject({ kind: 'error', id: 204, code: RPC_INVALID_PARAMS });

    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 205,
      method: 'usage.report',
      params: { leaseId: 'lease-1', epoch: 1, sessionId: 'sess-1', source: 'manual' },
    }))).toMatchObject({ kind: 'error', id: 205, code: RPC_INVALID_PARAMS });

    // Invalid params on session.state, session.events, tool.call, question.ask, git.pushed
    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 208,
      method: 'session.state',
      params: { leaseId: 'lease-1', epoch: 1, sessionId: 'sess-1', state: '' },
    }))).toMatchObject({ kind: 'error', id: 208, code: RPC_INVALID_PARAMS });

    for (const badQuestionId of ['q/1', '-q1', 'q 1', '../q']) {
      expect(parseJsonRpcMessage(JSON.stringify({
        jsonrpc: '2.0',
        id: 2081,
        method: 'question.ask',
        params: {
          leaseId: 'lease-1',
          epoch: 1,
          sessionId: 'sess-1',
          questionId: badQuestionId,
          question: 'Need clarification',
        },
      }))).toMatchObject({ kind: 'error', id: 2081, code: RPC_INVALID_PARAMS });
    }

    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 209,
      method: 'session.events',
      params: { leaseId: 'lease-1', epoch: 1, sessionId: 'sess-1', events: [{ seq: -1, kind: 'status', payload: {}, occurredAt: 'now' }] },
    }))).toMatchObject({ kind: 'error', id: 209, code: RPC_INVALID_PARAMS });

    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 210,
      method: 'tool.call',
      params: { leaseId: 'lease-1', epoch: 1, sessionId: 'sess-1', callId: 'c1', tool: 't1', arguments: 'not-an-object' },
    }))).toMatchObject({ kind: 'error', id: 210, code: RPC_INVALID_PARAMS });

    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 211,
      method: 'question.ask',
      params: { leaseId: 'lease-1', epoch: 1, sessionId: 'sess-1', questionId: 'q1', question: '' },
    }))).toMatchObject({ kind: 'error', id: 211, code: RPC_INVALID_PARAMS });

    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 212,
      method: 'git.pushed',
      params: { leaseId: 'lease-1', epoch: 1, sessionId: 'sess-1', branch: 'sf/r', baseSha: 'short', headSha: gitSha, changedFiles: [] },
    }))).toMatchObject({ kind: 'error', id: 212, code: RPC_INVALID_PARAMS });

    // Unknown field on extended hello heldSessions item
    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 206,
      method: 'hello',
      params: {
        runnerId: 'runner-1',
        version: '0.2.0',
        platform: 'linux',
        arch: 'x64',
        protocolVersions: [1],
        capacity: 1,
        heldSessions: [{ leaseId: 'l1', epoch: 1, sessionId: 's1', state: 'running', lastAckedSeq: 0, extra: 1 }],
      },
    }))).toMatchObject({ kind: 'error', id: 206, code: RPC_INVALID_PARAMS });

    // > 1 MiB frame rejected cleanly before JSON.parse
    const oversized = JSON.stringify({
      jsonrpc: '2.0',
      id: 207,
      method: 'question.ask',
      params: { leaseId: 'l1', epoch: 1, sessionId: 's1', questionId: 'q1', question: 'x'.repeat(MAX_FRAME_BYTES) },
    });
    expect(Buffer.byteLength(oversized, 'utf8')).toBeGreaterThan(MAX_FRAME_BYTES);
    expect(parseJsonRpcMessage(oversized)).toMatchObject({ kind: 'error', id: null, code: RPC_INVALID_REQUEST });
  });

  it('parses runner JSON-RPC result and error responses while rejecting malformed envelopes', () => {
    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 50,
      result: { accepted: true },
    }))).toEqual({
      kind: 'response',
      id: 50,
      result: { accepted: true },
    });

    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 'offer-2',
      result: { accepted: false, reason: 'CAPACITY_FULL' },
    }))).toEqual({
      kind: 'response',
      id: 'offer-2',
      result: { accepted: false, reason: 'CAPACITY_FULL' },
    });

    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 51,
      error: { code: RPC_LEASE_NOT_CURRENT, message: 'Epoch stale', data: { code: 'LEASE_NOT_CURRENT', detail: 'EPOCH_STALE' } },
    }))).toEqual({
      kind: 'error_response',
      id: 51,
      error: { code: RPC_LEASE_NOT_CURRENT, message: 'Epoch stale', data: { code: 'LEASE_NOT_CURRENT', detail: 'EPOCH_STALE' } },
    });

    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: { code: RPC_INVALID_REQUEST, message: 'Invalid Request' },
    }))).toEqual({
      kind: 'error_response',
      id: null,
      error: { code: RPC_INVALID_REQUEST, message: 'Invalid Request' },
    });

    // Reject ambiguous or malformed response envelopes
    expect(parseJsonRpcMessage(JSON.stringify({ jsonrpc: '2.0', id: null, result: { ok: true } })))
      .toMatchObject({ kind: 'error', code: RPC_INVALID_REQUEST });
    expect(parseJsonRpcMessage(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {}, error: { code: -1, message: 'both' } })))
      .toMatchObject({ kind: 'error', code: RPC_INVALID_REQUEST });
    expect(parseJsonRpcMessage(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {}, extra: 1 })))
      .toMatchObject({ kind: 'error', code: RPC_INVALID_REQUEST });
    expect(parseJsonRpcMessage(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 'bad', message: 'nope' } })))
      .toMatchObject({ kind: 'error', code: RPC_INVALID_REQUEST });

    expect(parseLeaseOfferResult({ accepted: true })).toEqual({ accepted: true });
    expect(parseLeaseOfferResult({ accepted: false, reason: 'ENGINE_UNAVAILABLE' }))
      .toEqual({ accepted: false, reason: 'ENGINE_UNAVAILABLE' });
    expect(parseLeaseOfferResult({ accepted: false })).toBeNull();
    expect(parseLeaseOfferResult({ accepted: true, reason: 'extra' })).toBeNull();
    expect(parseOkResult({ ok: true })).toEqual({ ok: true });
    expect(parseOkResult({ ok: false })).toBeNull();
  });
});

describe('session.activity_batch wire contract and ingest handler', () => {
  it('parses valid session.activity_batch requests and rejects missing id or >100 events', () => {
    expect(SessionActivityBatchParamsSchema).toBeDefined();

    const valid = parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 'batch-1',
      method: 'session.activity_batch',
      params: {
        runId: 'run-1',
        sessionRowId: 'sess-1',
        pieceId: 'p1',
        events: [
          { id: 'e1', type: 'tool.execution_start', data: { toolCallId: 'tc-1', toolName: 'view' } },
        ],
      },
    }));
    expect(valid).toEqual({
      kind: 'request',
      id: 'batch-1',
      method: 'session.activity_batch',
      params: {
        runId: 'run-1',
        sessionRowId: 'sess-1',
        pieceId: 'p1',
        events: [
          { id: 'e1', type: 'tool.execution_start', data: { toolCallId: 'tc-1', toolName: 'view' } },
        ],
      },
    });

    // Missing id -> RPC_INVALID_REQUEST
    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session.activity_batch',
      params: { runId: 'run-1', sessionRowId: 'sess-1', pieceId: null, events: [] },
    }))).toMatchObject({ kind: 'error', id: null, code: RPC_INVALID_REQUEST });

    // > 100 events -> RPC_INVALID_PARAMS
    const tooMany = Array.from({ length: 101 }, (_, i) => ({ id: `e-${i}`, type: 'session.info', data: {} }));
    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 42,
      method: 'session.activity_batch',
      params: { runId: 'run-1', sessionRowId: 'sess-1', pieceId: null, events: tooMany },
    }))).toMatchObject({ kind: 'error', id: 42, code: RPC_INVALID_PARAMS });

    // Exactly 100 events -> accepted
    const maxBatch = Array.from({ length: 100 }, (_, i) => ({ id: `e-${i}`, type: 'session.info', data: {} }));
    expect(parseJsonRpcMessage(JSON.stringify({
      jsonrpc: '2.0',
      id: 43,
      method: 'session.activity_batch',
      params: { runId: 'run-1', sessionRowId: 'sess-1', pieceId: null, events: maxBatch },
    }))).toMatchObject({ kind: 'request', id: 43, method: 'session.activity_batch' });
  });

  it('normalizes BYOC SDK events with deterministic byoc:<sessionRowId>:<event.id> sourceVersion and reports { accepted, deduped }', () => {
    const db = new SQLite(':memory:');
    try {
      db.pragma('foreign_keys=ON');
      migrate(db);
      db.exec(`
        INSERT INTO users VALUES ('alice');
        INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('id-1','alice','github','github.com','14');
        INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
          VALUES ('repo-1','github','github.com','5','7','https://github.com/org/repo');
        INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at)
          VALUES ('conn-1','repo-1','alice','id-1',1);
      `);
      const clock = { now: 50_000 };
      const store = createRunStore(db, () => clock.now);
      const bus = createActivityEventBus();
      const ingest = createActivityIngest({ store, bus, now: () => clock.now });
      const runId = store.createRun({
        requesterId: 'alice', connectionId: 'conn-1', repoId: 'repo-1', identityId: 'id-1',
        connectionGeneration: 1, copilotAccountId: 'cop-1', repoOwner: 'org', repoName: 'repo',
        providerRepoId: '7', defaultBranch: 'main', requesterLogin: 'alice', requesterGithubId: '14',
        workItemKey: '42', parentIssueNumber: 42, title: 'BYOC test', issueUrl: 'https://github.com/org/repo/issues/42',
        workMode: 'factory_managed',
        planner: { model: 'gpt-5', reasoningEffort: null },
        implementer: { model: 'gpt-5', reasoningEffort: null },
        reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
        merger: { model: 'gpt-5', reasoningEffort: null },
      });

      const handleBatch = createByocActivityIngestHandler(ingest);
      const batch = {
        runId,
        sessionRowId: 'byoc-sess-1',
        pieceId: 'p1',
        events: [
          { id: 'ev-1', type: 'subagent.started', agentId: 'ag-1', data: { toolCallId: 'sub-1', agentName: 'explore' } },
          { id: 'ev-2', type: 'tool.execution_start', agentId: 'ag-1', data: { toolCallId: 'tc-1', parentToolCallId: 'sub-1', toolName: 'grep' } },
          { type: 'session.warning', data: { warningType: 'quota', message: 'No id fallback' } },
          { id: 'ev-delta', type: 'assistant.message_delta', data: { deltaContent: 'dropped' } },
        ],
      };

      const first = handleBatch(batch);
      expect(first).toEqual({ accepted: 3, deduped: 0 });

      const rows = store.activityEvents(runId, { minLevel: 'trace', limit: 50 });
      expect(rows).toHaveLength(3);
      expect(rows[0]).toMatchObject({
        runtimeSource: 'byoc',
        sdkType: 'subagent.started',
        sourceVersion: 'byoc:byoc-sess-1:ev-1',
      });
      expect(rows[1]).toMatchObject({
        runtimeSource: 'byoc',
        sdkType: 'tool.execution_start',
        parentEventId: 'subagent:sub-1',
        sourceVersion: 'byoc:byoc-sess-1:ev-2',
      });
      expect(rows[2]!.sourceVersion).toMatch(/^byoc:byoc-sess-1:/);

      // Re-delivering exact same batch over reconnect deduplicates cleanly
      const replay = handleBatch(batch);
      expect(replay).toEqual({ accepted: 0, deduped: 3 });
      expect(store.activityEvents(runId, { minLevel: 'trace', limit: 50 })).toHaveLength(3);

      // Coalesced tool.shell_output flushes at batch end, long event.id hashes cleanly <=256, and re-delivery deduplicates
      const longId = 'e'.repeat(280);
      const shellBatch = {
        runId,
        sessionRowId: 'byoc-sess-1',
        pieceId: 'p1',
        events: [
          { id: longId, type: 'tool.execution_start', data: { toolCallId: 'sh-1', toolName: 'powershell' } },
          { id: 'ev-sh-1', type: 'tool.shell_output', data: { toolCallId: 'sh-1', stream: 'stdout', text: 'line 1' } },
        ],
      };
      expect(handleBatch(shellBatch)).toEqual({ accepted: 2, deduped: 0 });
      expect(handleBatch(shellBatch)).toEqual({ accepted: 0, deduped: 2 });

      // Repeated identical shell output in a separate batch (different event id) is preserved, while exact redelivery still deduplicates
      const repeatedShellBatch = {
        runId,
        sessionRowId: 'byoc-sess-1',
        pieceId: 'p1',
        events: [
          { id: 'ev-sh-2', type: 'tool.shell_output', data: { toolCallId: 'sh-1', stream: 'stdout', text: 'line 1' } },
        ],
      };
      expect(handleBatch(repeatedShellBatch)).toEqual({ accepted: 1, deduped: 0 });
      expect(handleBatch(repeatedShellBatch)).toEqual({ accepted: 0, deduped: 1 });

      // Retrying the same shell batch 25 times never exhausts the 20-chunk budget for fresh output
      for (let i = 0; i < 25; i += 1) {
        expect(handleBatch(repeatedShellBatch)).toEqual({ accepted: 0, deduped: 1 });
      }
      const freshAfterRetries = {
        runId,
        sessionRowId: 'byoc-sess-1',
        pieceId: 'p1',
        events: [
          { id: 'ev-sh-3-fresh', type: 'tool.shell_output', data: { toolCallId: 'sh-1', stream: 'stdout', text: 'line 3 fresh' } },
        ],
      };
      expect(handleBatch(freshAfterRetries)).toEqual({ accepted: 1, deduped: 0 });

      // Stream switch inside a batch keeps the trailing buffered chunk's origin distinct across batches
      const switchBatch1 = {
        runId,
        sessionRowId: 'byoc-sess-1',
        pieceId: 'p1',
        events: [
          { id: 'ev-sw-1a', type: 'tool.shell_output', data: { toolCallId: 'sh-sw', stream: 'stdout', text: 'ok\n' } },
          { id: 'ev-sw-1b', type: 'tool.shell_output', data: { toolCallId: 'sh-sw', stream: 'stderr', text: 'warn\n' } },
        ],
      };
      const switchBatch2 = {
        runId,
        sessionRowId: 'byoc-sess-1',
        pieceId: 'p1',
        events: [
          { id: 'ev-sw-2a', type: 'tool.shell_output', data: { toolCallId: 'sh-sw', stream: 'stderr', text: 'warn\n' } },
        ],
      };
      expect(handleBatch(switchBatch1)).toEqual({ accepted: 2, deduped: 0 });
      expect(handleBatch(switchBatch1)).toEqual({ accepted: 0, deduped: 2 });
      expect(handleBatch(switchBatch2)).toEqual({ accepted: 1, deduped: 0 });

      const allRows = store.activityEvents(runId, { minLevel: 'trace', limit: 50 });
      expect(allRows.filter((r) => r.sdkType === 'tool.shell_output' && r.eventId === 'tool:sh-1')).toHaveLength(3);
      expect(allRows.filter((r) => r.sdkType === 'tool.shell_output' && r.eventId === 'tool:sh-sw')).toHaveLength(3);
      expect(allRows.every((r) => (r.sourceVersion?.length ?? 0) <= 256)).toBe(true);

      // Coalesced shell_output flushed by tool.execution_complete, fallback toolCallId/event.id, custom `now`, and LRU eviction (>64 sessions)
      const timedHandler = createByocActivityIngestHandler(ingest, { now: () => 99_000 });
      expect(timedHandler({
        runId,
        sessionRowId: 'byoc-coalesce',
        pieceId: null,
        events: [
          { id: 'c1', type: 'tool.shell_output', data: { toolCallId: 'sh-c', stream: 'stdout', text: 'a\n' } },
          { id: 'c2', type: 'tool.shell_output', data: { toolCallId: 'sh-c', stream: 'stdout', text: 'b\n' } },
          { id: 'c3', type: 'tool.execution_complete', data: { toolCallId: 'sh-c', success: true } },
          { type: 'tool.shell_output', data: { stream: '  ', text: 'fallback id' } },
          { type: 'tool.execution_complete', data: {} },
        ],
      }).accepted).toBeGreaterThanOrEqual(3);

      for (let i = 0; i < 70; i += 1) {
        timedHandler({
          runId,
          sessionRowId: `evict-sess-${i}`,
          pieceId: null,
          events: [{ id: `ev-${i}`, type: 'session.info', data: { message: `s${i}` } }],
        });
      }
    } finally {
      db.close();
    }
  });
});
