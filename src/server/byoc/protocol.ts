import { createHash } from 'node:crypto';
import Type from 'typebox';
import Value from 'typebox/value';
import { LinkPath, RunnerArch, RunnerPlatform } from '../../shared/api/byoc-schemas.js';
import {
  createSdkEventNormalizer,
  type RawSdkEvent,
  type SdkEventNormalizer,
} from '../runs/activity/normalize.js';
import type { ActivityIngestPort } from '../runs/activity/types.js';

export const PAIRING_TICKET_PREFIX = 'sf-pair-1.';
export const PAIRING_TICKET_MAX_BYTES = 4096;
export const PAIRING_TTL_MS = 600_000;
export const PROTOCOL_VERSION = 1;
export const HEARTBEAT_INTERVAL_SECS = 30;
export const ONLINE_WINDOW_MS = 180_000;
export const MAX_BYOC_ACTIVITY_BATCH_EVENTS = 100;

export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INVALID_PAIRING = -32001;
export const RPC_RUNNER_MISMATCH = -32002;
export const RPC_UNSUPPORTED_PROTOCOL = -32004;

export interface LinkAddr {
  id: string;
  direct: string[];
  relay: string | null;
}

export interface PairingTicketPayload {
  v: 1;
  gateway: LinkAddr;
  secret: string;
  instanceName?: string;
}

export type RpcId = string | number;

export interface PairClaimParams {
  secret: string;
  runnerName: string;
  platform: RunnerPlatform;
  arch: RunnerArch;
  version: string;
  protocolVersions: number[];
}

export interface HelloParams {
  runnerId: string;
  runnerName?: string;
  version: string;
  platform: RunnerPlatform;
  arch: RunnerArch;
  protocolVersions: number[];
  capacity: number;
}

export interface HeartbeatParams {
  capacity: number;
  runningSessions?: number;
  parkedSessions?: number;
  path?: LinkPath | null;
}

export interface RunnerUnpairParams {
  runnerId: string;
}

export interface SessionActivityBatchParams {
  runId: string;
  sessionRowId: string;
  pieceId: string | null;
  events: RawSdkEvent[];
}

export interface ByocActivityIngestResult {
  accepted: number;
  deduped: number;
}

export type ByocActivityIngestHandler = (params: SessionActivityBatchParams) => ByocActivityIngestResult;

export type ParsedRpc =
  | { kind: 'request'; id: RpcId; method: 'pair.claim'; params: PairClaimParams }
  | { kind: 'request'; id: RpcId; method: 'hello'; params: HelloParams }
  | { kind: 'request'; id: RpcId; method: 'heartbeat'; params: HeartbeatParams }
  | { kind: 'request'; id: RpcId; method: 'runner.unpair'; params: RunnerUnpairParams }
  | { kind: 'request'; id: RpcId; method: 'session.activity_batch'; params: SessionActivityBatchParams }
  | { kind: 'error'; id: RpcId | null; code: number; message: string };

const BASE64URL_NO_PAD = /^[A-Za-z0-9_-]+$/;
const CONTROL_AND_HIDDEN_CHARS =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u3164\uFE00-\uFE0F\uFEFF\uFFA0\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

const LinkAddrSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  direct: Type.Array(Type.String({ minLength: 1 })),
  relay: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
}, { additionalProperties: false });

const PairingTicketPayloadSchema = Type.Object({
  v: Type.Literal(1),
  gateway: LinkAddrSchema,
  secret: Type.String({ minLength: 1 }),
  instanceName: Type.Optional(Type.String()),
}, { additionalProperties: false });

const protocolVersionsSchema = Type.Array(
  Type.Integer({ minimum: 1, maximum: 65_535 }),
  { minItems: 1, maxItems: 32 },
);
const capacityInt = Type.Integer({ minimum: 0, maximum: 65_535 });

const PairClaimParamsSchema = Type.Object({
  secret: Type.String({ minLength: 1, maxLength: 512 }),
  runnerName: Type.String({ minLength: 1, maxLength: 256 }),
  platform: RunnerPlatform,
  arch: RunnerArch,
  version: Type.String({ minLength: 1, maxLength: 256 }),
  protocolVersions: protocolVersionsSchema,
}, { additionalProperties: false });

const HelloParamsSchema = Type.Object({
  runnerId: Type.String({ minLength: 0, maxLength: 128 }),
  runnerName: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  version: Type.String({ minLength: 1, maxLength: 256 }),
  platform: RunnerPlatform,
  arch: RunnerArch,
  protocolVersions: protocolVersionsSchema,
  capacity: capacityInt,
}, { additionalProperties: false });

const HeartbeatParamsSchema = Type.Object({
  capacity: capacityInt,
  runningSessions: Type.Optional(capacityInt),
  parkedSessions: Type.Optional(capacityInt),
  path: Type.Optional(Type.Union([LinkPath, Type.Null()])),
}, { additionalProperties: false });

const RunnerUnpairParamsSchema = Type.Object({
  runnerId: Type.String({ minLength: 1, maxLength: 128 }),
}, { additionalProperties: false });

const SessionActivityBatchEventSchema = Type.Object({
  id: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  parentId: Type.Optional(Type.Union([Type.String({ maxLength: 256 }), Type.Null()])),
  timestamp: Type.Optional(Type.String({ maxLength: 64 })),
  agentId: Type.Optional(Type.String({ maxLength: 256 })),
  ephemeral: Type.Optional(Type.Boolean()),
  type: Type.String({ minLength: 1, maxLength: 128 }),
  data: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
}, { additionalProperties: true });

export const SessionActivityBatchParamsSchema = Type.Object({
  runId: Type.String({ minLength: 1, maxLength: 128 }),
  sessionRowId: Type.String({ minLength: 1, maxLength: 128 }),
  pieceId: Type.Union([Type.String({ minLength: 1, maxLength: 128 }), Type.Null()]),
  events: Type.Array(SessionActivityBatchEventSchema, {
    minItems: 0,
    maxItems: MAX_BYOC_ACTIVITY_BATCH_EVENTS,
  }),
}, { additionalProperties: false });

const ALLOWED_ENVELOPE_KEYS = new Set(['jsonrpc', 'id', 'method', 'params']);

function assertValidTicketPayload(value: unknown): asserts value is PairingTicketPayload {
  if (!Value.Check(PairingTicketPayloadSchema, value)) {
    throw new Error('Invalid pairing ticket payload.');
  }
  if (value.gateway.id.trim().length === 0) {
    throw new Error('Pairing ticket gateway.id must not be empty.');
  }
  if (value.secret.trim().length === 0) {
    throw new Error('Pairing ticket secret must not be empty.');
  }
  if (value.gateway.direct.some((addr) => addr.trim().length === 0)) {
    throw new Error('Pairing ticket direct addresses must not be blank.');
  }
  if (value.gateway.relay !== null && value.gateway.relay.trim().length === 0) {
    throw new Error('Pairing ticket relay URL must not be blank.');
  }
  if (value.gateway.direct.length === 0 && value.gateway.relay === null) {
    throw new Error('Pairing ticket must provide at least one direct address or a relay URL.');
  }
}

export function encodePairingTicket(payload: PairingTicketPayload): string {
  assertValidTicketPayload(payload);
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const ticket = `${PAIRING_TICKET_PREFIX}${encoded}`;
  if (Buffer.byteLength(ticket, 'utf8') > PAIRING_TICKET_MAX_BYTES) {
    throw new Error(`Pairing ticket exceeds maximum size of ${PAIRING_TICKET_MAX_BYTES} bytes.`);
  }
  return ticket;
}

export function decodePairingTicket(raw: string): PairingTicketPayload {
  if (Buffer.byteLength(raw, 'utf8') > PAIRING_TICKET_MAX_BYTES) {
    throw new Error(`Pairing ticket exceeds maximum size of ${PAIRING_TICKET_MAX_BYTES} bytes.`);
  }
  if (!raw.startsWith(PAIRING_TICKET_PREFIX)) {
    throw new Error('Pairing ticket has an unrecognized prefix.');
  }
  const encoded = raw.slice(PAIRING_TICKET_PREFIX.length);
  if (encoded.length === 0 || !BASE64URL_NO_PAD.test(encoded)) {
    throw new Error('Pairing ticket payload must be unpadded base64url.');
  }
  const bytes = Buffer.from(encoded, 'base64url');
  if (bytes.toString('base64url') !== encoded) {
    throw new Error('Pairing ticket payload is not canonical base64url.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decoder.decode(bytes));
  } catch {
    throw new Error('Pairing ticket payload is not valid UTF-8 JSON.');
  }
  assertValidTicketPayload(parsed);
  return parsed;
}

export function sanitizeRunnerName(raw: string): string {
  const cleaned = raw
    .replace(CONTROL_AND_HIDDEN_CHARS, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (cleaned.length === 0) {
    throw new Error('Runner name must not be empty.');
  }
  if (cleaned.length > 64) {
    throw new Error('Runner name must be at most 64 characters.');
  }
  return cleaned;
}

export function sanitizeVersion(raw: string): string {
  const cleaned = raw.replace(CONTROL_AND_HIDDEN_CHARS, '').trim();
  if (cleaned.length === 0) {
    throw new Error('Runner version must not be empty.');
  }
  if (cleaned.length > 64) {
    throw new Error('Runner version must be at most 64 characters.');
  }
  return cleaned;
}

function isValidRpcId(value: unknown): value is RpcId {
  return (typeof value === 'string' && value.length > 0 && value.length <= 256)
    || (typeof value === 'number' && Number.isSafeInteger(value));
}

function rpcError(id: RpcId | null, code: number, message: string): ParsedRpc {
  return { kind: 'error', id, code, message };
}

export function parseJsonRpcMessage(line: string): ParsedRpc {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return rpcError(null, RPC_PARSE_ERROR, 'Parse error');
  }

  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return rpcError(null, RPC_INVALID_REQUEST, 'Invalid Request');
  }

  const obj = raw as Record<string, unknown>;
  const id = isValidRpcId(obj['id']) ? obj['id'] : null;

  if (
    id === null
    || obj['jsonrpc'] !== '2.0'
    || typeof obj['method'] !== 'string'
    || obj['method'].length === 0
    || Object.keys(obj).some((key) => !ALLOWED_ENVELOPE_KEYS.has(key))
  ) {
    return rpcError(id, RPC_INVALID_REQUEST, 'Invalid Request');
  }

  const method = obj['method'];
  const params = obj['params'];

  switch (method) {
    case 'pair.claim': {
      if (!Value.Check(PairClaimParamsSchema, params) || params.secret.trim().length === 0) {
        return rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
      }
      try {
        return {
          kind: 'request',
          id,
          method,
          params: {
            ...params,
            runnerName: sanitizeRunnerName(params.runnerName),
            version: sanitizeVersion(params.version),
          },
        };
      } catch {
        return rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
      }
    }
    case 'hello': {
      if (!Value.Check(HelloParamsSchema, params)) {
        return rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
      }
      try {
        const version = sanitizeVersion(params.version);
        const sanitized: HelloParams = params.runnerName !== undefined
          ? {
              runnerId: params.runnerId,
              runnerName: sanitizeRunnerName(params.runnerName),
              version,
              platform: params.platform,
              arch: params.arch,
              protocolVersions: params.protocolVersions,
              capacity: params.capacity,
            }
          : {
              runnerId: params.runnerId,
              version,
              platform: params.platform,
              arch: params.arch,
              protocolVersions: params.protocolVersions,
              capacity: params.capacity,
            };
        return { kind: 'request', id, method, params: sanitized };
      } catch {
        return rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
      }
    }
    case 'heartbeat': {
      if (!Value.Check(HeartbeatParamsSchema, params)) {
        return rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
      }
      return { kind: 'request', id, method, params };
    }
    case 'runner.unpair': {
      if (!Value.Check(RunnerUnpairParamsSchema, params)) {
        return rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
      }
      return { kind: 'request', id, method, params };
    }
    case 'session.activity_batch': {
      if (
        !Value.Check(SessionActivityBatchParamsSchema, params)
        || params.runId.trim().length === 0
        || params.sessionRowId.trim().length === 0
      ) {
        return rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
      }
      return { kind: 'request', id, method, params: params as SessionActivityBatchParams };
    }
    default:
      return rpcError(id, RPC_METHOD_NOT_FOUND, 'Method not found');
  }
}

export function jsonRpcResult(id: RpcId, result: unknown): string {
  return JSON.stringify({ jsonrpc: '2.0', id, result });
}

export function jsonRpcError(
  id: RpcId | null,
  code: number,
  message: string,
  data?: Record<string, unknown>,
): string {
  const error = data !== undefined ? { code, message, data } : { code, message };
  return JSON.stringify({ jsonrpc: '2.0', id, error });
}

export function jsonRpcNotification(method: 'pairing.updated', params: { state: 'needs_copilot' | 'paired' }): string;
export function jsonRpcNotification(method: 'runner.unpaired', params: { runnerId: string }): string;
export function jsonRpcNotification(
  method: 'pairing.updated' | 'runner.unpaired',
  params: { state: 'needs_copilot' | 'paired' } | { runnerId: string },
): string {
  return JSON.stringify({ jsonrpc: '2.0', method, params });
}

const MAX_BYOC_NORMALIZERS = 256;

function boundedSourceVersion(raw: string): string {
  if (raw.length <= 256) return raw;
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 24);
  return `${raw.slice(0, 231)}:${hash}`;
}

function coalescedBufferKey(rawEvent: SessionActivityBatchParams['events'][number]): string | null {
  const rawType = typeof rawEvent.type === 'string' ? rawEvent.type.trim() : '';
  if (rawType !== 'tool.shell_output' && rawType !== 'tool.execution_partial_result') return null;
  const rawData = rawEvent.data;
  const data =
    rawData !== null && typeof rawData === 'object' && !Array.isArray(rawData)
      ? (rawData as Record<string, unknown>)
      : null;
  const rawToolCallId = data && typeof data['toolCallId'] === 'string' ? data['toolCallId'].trim() : '';
  const rawEventId = typeof rawEvent.id === 'string' ? rawEvent.id.trim() : '';
  const toolCallId = rawToolCallId || rawEventId || 'unknown';
  return `tool:${toolCallId}`.slice(0, 256);
}

export function createByocActivityIngestHandler(
  ingest: ActivityIngestPort,
  options?: { now?: () => number },
): ByocActivityIngestHandler {
  const normalizers = new Map<string, SdkEventNormalizer>();

  function getNormalizer(params: SessionActivityBatchParams): SdkEventNormalizer {
    const key = `${params.runId}:${params.sessionRowId}:${params.pieceId ?? ''}`;
    const existing = normalizers.get(key);
    if (existing !== undefined) {
      normalizers.delete(key);
      normalizers.set(key, existing);
      return existing;
    }
    const created = createSdkEventNormalizer({
      runId: params.runId,
      sessionRowId: params.sessionRowId,
      pieceId: params.pieceId,
      runtimeSource: 'byoc',
      ...(options?.now !== undefined && { now: options.now }),
    });
    normalizers.set(key, created);
    if (normalizers.size > MAX_BYOC_NORMALIZERS) {
      const oldest = normalizers.keys().next().value as string;
      normalizers.delete(oldest);
    }
    return created;
  }

  return (params: SessionActivityBatchParams): ByocActivityIngestResult => {
    const normalizer = getNormalizer(params);
    let accepted = 0;
    let deduped = 0;
    const bufferedOrigins = new Map<string, string[]>();

    for (let idx = 0; idx < params.events.length; idx += 1) {
      const rawEvent = params.events[idx]!;
      const baseVersion =
        typeof rawEvent.id === 'string' && rawEvent.id.length > 0
          ? `byoc:${params.sessionRowId}:${rawEvent.id}`
          : `byoc:${params.sessionRowId}:idx:${idx}:${createHash('sha256')
              .update(JSON.stringify([params.runId, params.sessionRowId, idx, rawEvent]))
              .digest('hex')
              .slice(0, 24)}`;

      const bufferKey = coalescedBufferKey(rawEvent);
      if (bufferKey !== null && normalizer.isDuplicateCoalesced(rawEvent)) {
        deduped += 1;
        continue;
      }
      const normalized = normalizer.ingest(rawEvent);
      if (bufferKey !== null) {
        if (normalized.length === 0) {
          const origins = bufferedOrigins.get(bufferKey);
          if (origins) origins.push(baseVersion);
          else bufferedOrigins.set(bufferKey, [baseVersion]);
        } else {
          const last = normalized[normalized.length - 1]!;
          const rawType = rawEvent.type.trim();
          const rawData = rawEvent.data;
          const rawStream =
            rawData !== null && typeof rawData === 'object' && !Array.isArray(rawData) &&
            typeof (rawData as Record<string, unknown>)['stream'] === 'string'
              ? ((rawData as Record<string, unknown>)['stream'] as string).trim() || undefined
              : undefined;
          if (last.sdkType === rawType && last.payload['stream'] === rawStream) {
            bufferedOrigins.delete(bufferKey);
          } else {
            bufferedOrigins.set(bufferKey, [baseVersion]);
          }
        }
      } else if (typeof rawEvent.type === 'string' && rawEvent.type.trim() === 'tool.execution_complete') {
        const rawData = rawEvent.data;
        if (
          rawData !== null && typeof rawData === 'object' && !Array.isArray(rawData) &&
          typeof (rawData as Record<string, unknown>)['toolCallId'] === 'string'
        ) {
          const tcId = ((rawData as Record<string, unknown>)['toolCallId'] as string).trim();
          if (tcId) bufferedOrigins.delete(`tool:${tcId}`.slice(0, 256));
        }
      }

      for (let subIdx = 0; subIdx < normalized.length; subIdx += 1) {
        const item = normalized[subIdx]!;
        const isPrimary = subIdx === normalized.length - 1;
        const sourceVersion = boundedSourceVersion(
          normalized.length === 1 || isPrimary ? baseVersion : `${baseVersion}:flush:${subIdx}`,
        );
        const saved = ingest.record({ ...item, sourceVersion });
        if (saved !== null) accepted += 1;
        else deduped += 1;
      }
    }

    const flushed = normalizer.flush();
    for (let flushIdx = 0; flushIdx < flushed.length; flushIdx += 1) {
      const item = flushed[flushIdx]!;
      const origins = bufferedOrigins.get(item.eventId) ?? [];
      const digest = createHash('sha256')
        .update(JSON.stringify([item.eventId, item.sdkType, origins, item.payload]))
        .digest('hex')
        .slice(0, 24);
      const sourceVersion = boundedSourceVersion(
        `byoc:${params.sessionRowId}:flush:${item.eventId}:${digest}`,
      );
      const saved = ingest.record({ ...item, sourceVersion });
      if (saved !== null) accepted += 1;
      else deduped += 1;
    }

    return { accepted, deduped };
  };
}
