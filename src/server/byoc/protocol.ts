import { createHash } from 'node:crypto';
import Type from 'typebox';
import Value from 'typebox/value';
import { LinkPath, RunnerArch, RunnerPlatform } from '../../shared/api/byoc-schemas.js';
import { opaqueIdSegment } from '../../shared/api/opaque-id.js';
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
export const MAX_FRAME_BYTES = 1024 * 1024;
export const MAX_BLOB_CHUNK_BYTES = 256 * 1024;
export const RUNNER_CAPABILITIES = ['sessions.v1', 'mcp.shim.v1'] as const;
export const MAX_BYOC_ACTIVITY_BATCH_EVENTS = 100;

export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INVALID_PAIRING = -32001;
export const RPC_RUNNER_MISMATCH = -32002;
export const RPC_UNSUPPORTED_PROTOCOL = -32004;
export const RPC_LEASE_NOT_CURRENT = -32010;

export type LeaseNotCurrentDetail = 'LAPSED' | 'REVOKED' | 'MOVED' | 'EPOCH_STALE';

export interface LeaseNotCurrentErrorData {
  code: 'LEASE_NOT_CURRENT';
  detail: LeaseNotCurrentDetail;
}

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

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface PairClaimParams {
  secret: string;
  runnerName: string;
  platform: RunnerPlatform;
  arch: RunnerArch;
  version: string;
  protocolVersions: number[];
}

export interface HeldSessionSummary {
  leaseId: string;
  epoch: number;
  sessionId: string;
  state: string;
  lastAckedSeq: number;
}

export interface HelloParams {
  runnerId: string;
  runnerName?: string;
  version: string;
  platform: RunnerPlatform;
  arch: RunnerArch;
  protocolVersions: number[];
  capacity: number;
  capabilities?: string[];
  engineAvailable?: boolean;
  heldSessions?: HeldSessionSummary[];
}

export interface ReadoptedSession {
  leaseId: string;
  epoch: number;
}

export interface WelcomeResult {
  protocolVersion: number;
  pairingState: 'needs_copilot' | 'paired';
  heartbeatIntervalSecs: number;
  runnerId?: string;
  capabilities?: string[];
  gatewayAddr?: LinkAddr;
  readoptedSessions?: ReadoptedSession[];
}

export interface HeartbeatParams {
  capacity: number;
  runningSessions?: number;
  parkedSessions?: number;
  path?: LinkPath | null;
  engineAvailable?: boolean;
}

export interface RunnerUnpairParams {
  runnerId: string;
}

export interface CommitAuthor {
  name: string;
  email: string;
}

export interface LeaseOfferParams {
  leaseId: string;
  epoch: number;
  runId: string;
  sessionId: string;
  role: string;
  passKind: string;
  repoUrl: string;
  defaultBranch: string;
  branchName: string;
  baseSha: string;
  expectedHeadSha: string | null;
  headMustExist: boolean;
  allowedWritePrefixes?: string[];
  model: string;
  reasoningEffort: string;
  instructions: string;
  prompt: string;
  loadoutDigest: string;
  author: CommitAuthor;
  commitMessage: string;
  pushBranch: boolean;
  timeoutSecs: number;
}

export type LeaseOfferResult =
  | { accepted: true }
  | { accepted: false; reason: string };

export interface LeaseRevokeParams {
  leaseId: string;
  epoch: number;
  reason: string;
}

export interface QuestionAnswerParams {
  leaseId: string;
  epoch: number;
  sessionId: string;
  questionId: string;
  answer: string;
}

export interface TokenRotatedParams {
  kind: 'copilot';
}

export interface GatewayRelayUpdatedParams {
  relay: string | null;
}

export interface LoadoutGetParams {
  leaseId: string;
  epoch: number;
  loadoutDigest: string;
}

export interface LoadoutFileEntry {
  path: string;
  sha256: string;
  size: number;
  mode: string;
}

export interface LoadoutMcpToolEntry {
  name: string;
  description: string;
  inputSchema: unknown;
  schemaHash: string;
}

export interface LoadoutManifest {
  digest?: string;
  files: LoadoutFileEntry[];
  mcpTools: LoadoutMcpToolEntry[];
  builtinTools: string[];
}

export interface LoadoutGetResult {
  digest: string;
  manifest: LoadoutManifest;
}

export interface BlobGetParams {
  leaseId: string;
  epoch: number;
  sha256: string;
  offset: number;
  length: number;
}

export interface BlobGetResult {
  dataBase64: string;
  totalSize: number;
  eof: boolean;
}

export type TokenKind = 'copilot' | 'repository';
export type TokenPurpose = 'initial' | 'refresh' | 'clone' | 'push';

export interface TokenGetParams {
  leaseId: string;
  epoch: number;
  sessionId: string;
  kind: TokenKind;
  purpose?: TokenPurpose;
  branch?: string;
  headSha?: string;
}

export interface TokenGetResult {
  token: string;
  expiresInSecs: number;
}

export interface SessionStateParams {
  leaseId: string;
  epoch: number;
  sessionId: string;
  state: string;
  headSha?: string;
  baseSha?: string;
  resultSha?: string;
  errorCode?: string;
  errorCategory?: string;
  errorNote?: string;
  exitCode?: number;
}

export interface SessionEventItem {
  seq: number;
  kind: string;
  payload: unknown;
  occurredAt: string;
  sdkType?: string;
  eventId?: string;
  parentEventId?: string;
}

export interface SessionEventsParams {
  leaseId: string;
  epoch: number;
  sessionId: string;
  events: SessionEventItem[];
}

export interface SessionEventsResult {
  ackedSeq: number;
}

export interface UsageReportParams {
  leaseId: string;
  epoch: number;
  sessionId: string;
  aiCredits?: number;
  premiumRequests?: number;
  source: 'sdk';
}

export interface ToolCallParams {
  leaseId: string;
  epoch: number;
  sessionId: string;
  callId: string;
  tool: string;
  arguments: Record<string, unknown>;
}

export type ToolCallOutcome = 'ok' | 'tool_error' | 'refused' | 'failed';

export interface ToolCallResultBlob {
  sha256: string;
  size: number;
}

export interface ToolCallResult {
  callId: string;
  outcome: ToolCallOutcome;
  code?: string;
  message?: string;
  content?: unknown;
  structuredContent?: unknown;
  resultBlob?: ToolCallResultBlob;
}

export interface QuestionAskParams {
  leaseId: string;
  epoch: number;
  sessionId: string;
  questionId: string;
  question: string;
  choices?: string[];
}

export interface GitChangedFile {
  path: string;
  status: string;
}

export interface GitPushedParams {
  leaseId: string;
  epoch: number;
  sessionId: string;
  branch: string;
  baseSha: string;
  headSha: string;
  changedFiles: GitChangedFile[];
}

export interface OkResult {
  ok: true;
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
  | { kind: 'request'; id: RpcId; method: 'loadout.get'; params: LoadoutGetParams }
  | { kind: 'request'; id: RpcId; method: 'blob.get'; params: BlobGetParams }
  | { kind: 'request'; id: RpcId; method: 'token.get'; params: TokenGetParams }
  | { kind: 'request'; id: RpcId; method: 'session.state'; params: SessionStateParams }
  | { kind: 'request'; id: RpcId; method: 'session.events'; params: SessionEventsParams }
  | { kind: 'request'; id: RpcId; method: 'usage.report'; params: UsageReportParams }
  | { kind: 'request'; id: RpcId; method: 'tool.call'; params: ToolCallParams }
  | { kind: 'request'; id: RpcId; method: 'question.ask'; params: QuestionAskParams }
  | { kind: 'request'; id: RpcId; method: 'git.pushed'; params: GitPushedParams }
  | { kind: 'request'; id: RpcId; method: 'session.activity_batch'; params: SessionActivityBatchParams }
  | { kind: 'response'; id: RpcId; result: unknown }
  | { kind: 'error_response'; id: RpcId | null; error: JsonRpcErrorObject }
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
const nonNegSafeInt = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const nonEmptyId = Type.String({ minLength: 1, maxLength: 128 });
const opaqueId = Type.String({ pattern: `^${opaqueIdSegment}$` });
const sha256Hex = Type.String({ pattern: '^[0-9a-f]{64}$' });
const gitShaHex = Type.String({ pattern: '^[0-9a-f]{40,64}$' });

const PairClaimParamsSchema = Type.Object({
  secret: Type.String({ minLength: 1, maxLength: 512 }),
  runnerName: Type.String({ minLength: 1, maxLength: 256 }),
  platform: RunnerPlatform,
  arch: RunnerArch,
  version: Type.String({ minLength: 1, maxLength: 256 }),
  protocolVersions: protocolVersionsSchema,
}, { additionalProperties: false });

const HeldSessionSummarySchema = Type.Object({
  leaseId: nonEmptyId,
  epoch: nonNegSafeInt,
  sessionId: nonEmptyId,
  state: Type.String({ minLength: 1, maxLength: 64 }),
  lastAckedSeq: nonNegSafeInt,
}, { additionalProperties: false });

const HelloParamsSchema = Type.Object({
  runnerId: Type.String({ minLength: 0, maxLength: 128 }),
  runnerName: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  version: Type.String({ minLength: 1, maxLength: 256 }),
  platform: RunnerPlatform,
  arch: RunnerArch,
  protocolVersions: protocolVersionsSchema,
  capacity: capacityInt,
  capabilities: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 32 })),
  engineAvailable: Type.Optional(Type.Boolean()),
  heldSessions: Type.Optional(Type.Array(HeldSessionSummarySchema, { maxItems: 256 })),
}, { additionalProperties: false });

const HeartbeatParamsSchema = Type.Object({
  capacity: capacityInt,
  runningSessions: Type.Optional(capacityInt),
  parkedSessions: Type.Optional(capacityInt),
  path: Type.Optional(Type.Union([LinkPath, Type.Null()])),
  engineAvailable: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

const RunnerUnpairParamsSchema = Type.Object({
  runnerId: Type.String({ minLength: 1, maxLength: 128 }),
}, { additionalProperties: false });

const LoadoutGetParamsSchema = Type.Object({
  leaseId: nonEmptyId,
  epoch: nonNegSafeInt,
  loadoutDigest: sha256Hex,
}, { additionalProperties: false });

const BlobGetParamsSchema = Type.Object({
  leaseId: nonEmptyId,
  epoch: nonNegSafeInt,
  sha256: sha256Hex,
  offset: nonNegSafeInt,
  length: Type.Integer({ minimum: 1, maximum: MAX_BLOB_CHUNK_BYTES }),
}, { additionalProperties: false });

const TokenGetParamsSchema = Type.Object({
  leaseId: nonEmptyId,
  epoch: nonNegSafeInt,
  sessionId: nonEmptyId,
  kind: Type.Enum(['copilot', 'repository']),
  purpose: Type.Optional(Type.Enum(['initial', 'refresh', 'clone', 'push'])),
  branch: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  headSha: Type.Optional(gitShaHex),
}, { additionalProperties: false });

const SessionStateParamsSchema = Type.Object({
  leaseId: nonEmptyId,
  epoch: nonNegSafeInt,
  sessionId: nonEmptyId,
  state: Type.String({ minLength: 1, maxLength: 64 }),
  headSha: Type.Optional(gitShaHex),
  baseSha: Type.Optional(gitShaHex),
  resultSha: Type.Optional(gitShaHex),
  errorCode: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  errorCategory: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  errorNote: Type.Optional(Type.String({ maxLength: 4096 })),
  exitCode: Type.Optional(Type.Integer({ minimum: -2_147_483_648, maximum: 2_147_483_647 })),
}, { additionalProperties: false });

const SessionEventItemSchema = Type.Object({
  seq: nonNegSafeInt,
  kind: Type.String({ minLength: 1, maxLength: 64 }),
  payload: Type.Unknown(),
  occurredAt: Type.String({ minLength: 1, maxLength: 64 }),
  sdkType: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  eventId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  parentEventId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
}, { additionalProperties: false });

const SessionEventsParamsSchema = Type.Object({
  leaseId: nonEmptyId,
  epoch: nonNegSafeInt,
  sessionId: nonEmptyId,
  events: Type.Array(SessionEventItemSchema, { maxItems: 512 }),
}, { additionalProperties: false });

const UsageReportParamsSchema = Type.Object({
  leaseId: nonEmptyId,
  epoch: nonNegSafeInt,
  sessionId: nonEmptyId,
  aiCredits: Type.Optional(Type.Number({ minimum: 0 })),
  premiumRequests: Type.Optional(nonNegSafeInt),
  source: Type.Literal('sdk'),
}, { additionalProperties: false });

const ToolCallParamsSchema = Type.Object({
  leaseId: nonEmptyId,
  epoch: nonNegSafeInt,
  sessionId: nonEmptyId,
  callId: nonEmptyId,
  tool: Type.String({ minLength: 1, maxLength: 128 }),
  arguments: Type.Record(Type.String(), Type.Unknown()),
}, { additionalProperties: false });

const QuestionAskParamsSchema = Type.Object({
  leaseId: nonEmptyId,
  epoch: nonNegSafeInt,
  sessionId: nonEmptyId,
  questionId: opaqueId,
  question: Type.String({ minLength: 1, maxLength: 8192 }),
  choices: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { maxItems: 64 })),
}, { additionalProperties: false });

const GitChangedFileSchema = Type.Object({
  path: Type.String({ minLength: 1, maxLength: 1024 }),
  status: Type.String({ minLength: 1, maxLength: 32 }),
}, { additionalProperties: false });

const GitPushedParamsSchema = Type.Object({
  leaseId: nonEmptyId,
  epoch: nonNegSafeInt,
  sessionId: nonEmptyId,
  branch: Type.String({ minLength: 1, maxLength: 256 }),
  baseSha: gitShaHex,
  headSha: gitShaHex,
  changedFiles: Type.Array(GitChangedFileSchema, { maxItems: 10_000 }),
}, { additionalProperties: false });

const JsonRpcErrorObjectSchema = Type.Object({
  code: Type.Integer({ minimum: -2_147_483_648, maximum: 2_147_483_647 }),
  message: Type.String({ maxLength: 4096 }),
  data: Type.Optional(Type.Unknown()),
}, { additionalProperties: false });

export const LeaseOfferResultSchema = Type.Union([
  Type.Object({ accepted: Type.Literal(true) }, { additionalProperties: false }),
  Type.Object({
    accepted: Type.Literal(false),
    reason: Type.String({ minLength: 1, maxLength: 256 }),
  }, { additionalProperties: false }),
]);

export const OkResultSchema = Type.Object({
  ok: Type.Literal(true),
}, { additionalProperties: false });

const ALLOWED_REQUEST_ENVELOPE_KEYS = new Set(['jsonrpc', 'id', 'method', 'params']);
const ALLOWED_RESULT_ENVELOPE_KEYS = new Set(['jsonrpc', 'id', 'result']);
const ALLOWED_ERROR_ENVELOPE_KEYS = new Set(['jsonrpc', 'id', 'error']);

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
  if (Buffer.byteLength(line, 'utf8') > MAX_FRAME_BYTES) {
    return rpcError(null, RPC_INVALID_REQUEST, 'Frame exceeds maximum size');
  }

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

  if (obj['jsonrpc'] !== '2.0') {
    return rpcError(id, RPC_INVALID_REQUEST, 'Invalid Request');
  }

  const keys = Object.keys(obj);
  const hasMethod = 'method' in obj;
  const hasResult = 'result' in obj;
  const hasError = 'error' in obj;

  if (!hasMethod) {
    if (hasResult && !hasError) {
      if (id === null || keys.some((key) => !ALLOWED_RESULT_ENVELOPE_KEYS.has(key))) {
        return rpcError(id, RPC_INVALID_REQUEST, 'Invalid Request');
      }
      return { kind: 'response', id, result: obj['result'] };
    }
    if (hasError && !hasResult) {
      const hasValidId = obj['id'] === null || id !== null;
      if (
        !('id' in obj)
        || !hasValidId
        || keys.some((key) => !ALLOWED_ERROR_ENVELOPE_KEYS.has(key))
        || !Value.Check(JsonRpcErrorObjectSchema, obj['error'])
      ) {
        return rpcError(id, RPC_INVALID_REQUEST, 'Invalid Request');
      }
      return {
        kind: 'error_response',
        id: obj['id'] === null ? null : id,
        error: obj['error'] as JsonRpcErrorObject,
      };
    }
    return rpcError(id, RPC_INVALID_REQUEST, 'Invalid Request');
  }

  if (
    id === null
    || typeof obj['method'] !== 'string'
    || obj['method'].length === 0
    || keys.some((key) => !ALLOWED_REQUEST_ENVELOPE_KEYS.has(key))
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
        const sanitized: HelloParams = {
          runnerId: params.runnerId,
          ...(params.runnerName !== undefined ? { runnerName: sanitizeRunnerName(params.runnerName) } : {}),
          version,
          platform: params.platform,
          arch: params.arch,
          protocolVersions: params.protocolVersions,
          capacity: params.capacity,
          ...(params.capabilities !== undefined ? { capabilities: params.capabilities } : {}),
          ...(params.engineAvailable !== undefined ? { engineAvailable: params.engineAvailable } : {}),
          ...(params.heldSessions !== undefined ? { heldSessions: params.heldSessions } : {}),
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
    case 'loadout.get': {
      if (!Value.Check(LoadoutGetParamsSchema, params)) {
        return rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
      }
      return { kind: 'request', id, method, params };
    }
    case 'blob.get': {
      if (!Value.Check(BlobGetParamsSchema, params)) {
        return rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
      }
      return { kind: 'request', id, method, params };
    }
    case 'token.get': {
      if (!Value.Check(TokenGetParamsSchema, params)) {
        return rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
      }
      return { kind: 'request', id, method, params };
    }
    case 'session.state': {
      if (!Value.Check(SessionStateParamsSchema, params)) {
        return rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
      }
      return { kind: 'request', id, method, params };
    }
    case 'session.events': {
      if (!Value.Check(SessionEventsParamsSchema, params)) {
        return rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
      }
      return { kind: 'request', id, method, params };
    }
    case 'usage.report': {
      if (!Value.Check(UsageReportParamsSchema, params)) {
        return rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
      }
      return { kind: 'request', id, method, params };
    }
    case 'tool.call': {
      if (!Value.Check(ToolCallParamsSchema, params)) {
        return rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
      }
      return { kind: 'request', id, method, params };
    }
    case 'question.ask': {
      if (!Value.Check(QuestionAskParamsSchema, params)) {
        return rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
      }
      return { kind: 'request', id, method, params };
    }
    case 'git.pushed': {
      if (!Value.Check(GitPushedParamsSchema, params)) {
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

export function leaseNotCurrentErrorData(detail: LeaseNotCurrentDetail): LeaseNotCurrentErrorData {
  return { code: 'LEASE_NOT_CURRENT', detail };
}

export function jsonRpcLeaseNotCurrentError(
  id: RpcId | null,
  detail: LeaseNotCurrentDetail,
  message = 'Lease is not current',
): string {
  return jsonRpcError(id, RPC_LEASE_NOT_CURRENT, message, { ...leaseNotCurrentErrorData(detail) });
}

export function parseLeaseOfferResult(value: unknown): LeaseOfferResult | null {
  return Value.Check(LeaseOfferResultSchema, value) ? (value as LeaseOfferResult) : null;
}

export function parseOkResult(value: unknown): OkResult | null {
  return Value.Check(OkResultSchema, value) ? (value as OkResult) : null;
}

export function jsonRpcRequest(id: RpcId, method: 'lease.offer', params: LeaseOfferParams): string;
export function jsonRpcRequest(id: RpcId, method: 'lease.revoke', params: LeaseRevokeParams): string;
export function jsonRpcRequest(id: RpcId, method: 'question.answer', params: QuestionAnswerParams): string;
export function jsonRpcRequest(
  id: RpcId,
  method: 'lease.offer' | 'lease.revoke' | 'question.answer',
  params: LeaseOfferParams | LeaseRevokeParams | QuestionAnswerParams,
): string {
  return JSON.stringify({ jsonrpc: '2.0', id, method, params });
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
export function jsonRpcNotification(method: 'token.rotated', params: TokenRotatedParams): string;
export function jsonRpcNotification(method: 'gateway.relay_updated', params: GatewayRelayUpdatedParams): string;
export function jsonRpcNotification(
  method: 'pairing.updated' | 'runner.unpaired' | 'token.rotated' | 'gateway.relay_updated',
  params: { state: 'needs_copilot' | 'paired' } | { runnerId: string } | TokenRotatedParams | GatewayRelayUpdatedParams,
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
