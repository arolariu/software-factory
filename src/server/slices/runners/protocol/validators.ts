import Type from 'typebox';
import Value from 'typebox/value';
import { OPAQUE_ID_SEGMENT } from '../../../../shared/core/constants.js';
import {
  MAX_RUNNER_NAME_LENGTH,
  MAX_RUNNER_VERSION_LENGTH,
} from '../../../../shared/slices/runners/constants.js';
import {
  LinkPath,
  RunnerArch,
  RunnerPlatform,
} from '../../../../shared/slices/runners/schemas.js';
import {
  BASE64URL_NO_PAD_PATTERN,
  CONTROL_AND_HIDDEN_CHARS_PATTERN,
  MAX_BLOB_CHUNK_BYTES,
  MAX_BYOC_ACTIVITY_BATCH_EVENTS,
  PAIRING_TICKET_MAX_BYTES,
  PAIRING_TICKET_PREFIX,
} from '../constants.js';
import type {
  LeaseOfferResult,
  OkResult,
  PairingTicketPayload,
} from '../types.js';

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
const opaqueId = Type.String({ pattern: `^${OPAQUE_ID_SEGMENT}$` });
const sha256Hex = Type.String({ pattern: '^[0-9a-f]{64}$' });
const gitShaHex = Type.String({ pattern: '^[0-9a-f]{40,64}$' });

/** TypeBox schema validating inbound `pair.claim` JSON-RPC parameters. */
export const PairClaimParamsSchema = Type.Object({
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

/** TypeBox schema validating inbound `hello` JSON-RPC parameters. */
export const HelloParamsSchema = Type.Object({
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

/** TypeBox schema validating inbound `heartbeat` JSON-RPC parameters. */
export const HeartbeatParamsSchema = Type.Object({
  capacity: capacityInt,
  runningSessions: Type.Optional(capacityInt),
  parkedSessions: Type.Optional(capacityInt),
  path: Type.Optional(Type.Union([LinkPath, Type.Null()])),
  engineAvailable: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

/** TypeBox schema validating inbound `runner.unpair` JSON-RPC parameters. */
export const RunnerUnpairParamsSchema = Type.Object({
  runnerId: Type.String({ minLength: 1, maxLength: 128 }),
}, { additionalProperties: false });

/** TypeBox schema validating inbound `loadout.get` JSON-RPC parameters. */
export const LoadoutGetParamsSchema = Type.Object({
  leaseId: nonEmptyId,
  epoch: nonNegSafeInt,
  loadoutDigest: sha256Hex,
}, { additionalProperties: false });

/** TypeBox schema validating inbound `blob.get` JSON-RPC parameters. */
export const BlobGetParamsSchema = Type.Object({
  leaseId: nonEmptyId,
  epoch: nonNegSafeInt,
  sha256: sha256Hex,
  offset: nonNegSafeInt,
  length: Type.Integer({ minimum: 1, maximum: MAX_BLOB_CHUNK_BYTES }),
}, { additionalProperties: false });

/** TypeBox schema validating inbound `token.get` JSON-RPC parameters. */
export const TokenGetParamsSchema = Type.Object({
  leaseId: nonEmptyId,
  epoch: nonNegSafeInt,
  sessionId: nonEmptyId,
  kind: Type.Enum(['copilot', 'repository']),
  purpose: Type.Optional(Type.Enum(['initial', 'refresh', 'clone', 'push'])),
  branch: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  headSha: Type.Optional(gitShaHex),
}, { additionalProperties: false });

/** TypeBox schema validating inbound `session.state` JSON-RPC parameters. */
export const SessionStateParamsSchema = Type.Object({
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

/** TypeBox schema validating inbound `session.events` JSON-RPC parameters. */
export const SessionEventsParamsSchema = Type.Object({
  leaseId: nonEmptyId,
  epoch: nonNegSafeInt,
  sessionId: nonEmptyId,
  events: Type.Array(SessionEventItemSchema, { maxItems: 512 }),
}, { additionalProperties: false });

/** TypeBox schema validating inbound `usage.report` JSON-RPC parameters. */
export const UsageReportParamsSchema = Type.Object({
  leaseId: nonEmptyId,
  epoch: nonNegSafeInt,
  sessionId: nonEmptyId,
  aiCredits: Type.Optional(Type.Number({ minimum: 0 })),
  premiumRequests: Type.Optional(nonNegSafeInt),
  source: Type.Literal('sdk'),
}, { additionalProperties: false });

/** TypeBox schema validating inbound `tool.call` JSON-RPC parameters. */
export const ToolCallParamsSchema = Type.Object({
  leaseId: nonEmptyId,
  epoch: nonNegSafeInt,
  sessionId: nonEmptyId,
  callId: nonEmptyId,
  tool: Type.String({ minLength: 1, maxLength: 128 }),
  arguments: Type.Record(Type.String(), Type.Unknown()),
}, { additionalProperties: false });

/** TypeBox schema validating inbound `question.ask` JSON-RPC parameters. */
export const QuestionAskParamsSchema = Type.Object({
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

/** TypeBox schema validating inbound `git.pushed` JSON-RPC parameters. */
export const GitPushedParamsSchema = Type.Object({
  leaseId: nonEmptyId,
  epoch: nonNegSafeInt,
  sessionId: nonEmptyId,
  branch: Type.String({ minLength: 1, maxLength: 256 }),
  baseSha: gitShaHex,
  headSha: gitShaHex,
  changedFiles: Type.Array(GitChangedFileSchema, { maxItems: 10_000 }),
}, { additionalProperties: false });

/** TypeBox schema validating inbound JSON-RPC 2.0 `error` objects. */
export const JsonRpcErrorObjectSchema = Type.Object({
  code: Type.Integer({ minimum: -2_147_483_648, maximum: 2_147_483_647 }),
  message: Type.String({ maxLength: 4096 }),
  data: Type.Optional(Type.Unknown()),
}, { additionalProperties: false });

/** TypeBox schema validating runner responses to `lease.offer`. */
export const LeaseOfferResultSchema = Type.Union([
  Type.Object({ accepted: Type.Literal(true) }, { additionalProperties: false }),
  Type.Object({
    accepted: Type.Literal(false),
    reason: Type.String({ minLength: 1, maxLength: 256 }),
  }, { additionalProperties: false }),
]);

/** TypeBox schema validating `{ ok: true }` runner responses. */
export const OkResultSchema = Type.Object({
  ok: Type.Literal(true),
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

/** TypeBox schema validating inbound `session.activity_batch` JSON-RPC parameters. */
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

/** Encodes and validates a `v1` BYOC pairing ticket prefixed with `sf-pair-1.`. */
export function encodePairingTicket(payload: PairingTicketPayload): string {
  assertValidTicketPayload(payload);
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const ticket = `${PAIRING_TICKET_PREFIX}${encoded}`;
  if (Buffer.byteLength(ticket, 'utf8') > PAIRING_TICKET_MAX_BYTES) {
    throw new Error(`Pairing ticket exceeds maximum size of ${PAIRING_TICKET_MAX_BYTES} bytes.`);
  }
  return ticket;
}

/** Decodes and validates a canonical `sf-pair-1.` base64url pairing ticket. */
export function decodePairingTicket(raw: string): PairingTicketPayload {
  if (Buffer.byteLength(raw, 'utf8') > PAIRING_TICKET_MAX_BYTES) {
    throw new Error(`Pairing ticket exceeds maximum size of ${PAIRING_TICKET_MAX_BYTES} bytes.`);
  }
  if (!raw.startsWith(PAIRING_TICKET_PREFIX)) {
    throw new Error('Pairing ticket has an unrecognized prefix.');
  }
  const encoded = raw.slice(PAIRING_TICKET_PREFIX.length);
  if (encoded.length === 0 || !BASE64URL_NO_PAD_PATTERN.test(encoded)) {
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

/** Strips hidden/control characters, normalizes whitespace, and enforces `1..64` length on runner names. */
export function sanitizeRunnerName(raw: string): string {
  const cleaned = raw
    .replace(CONTROL_AND_HIDDEN_CHARS_PATTERN, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (cleaned.length === 0) {
    throw new Error('Runner name must not be empty.');
  }
  if (cleaned.length > MAX_RUNNER_NAME_LENGTH) {
    throw new Error(`Runner name must be at most ${MAX_RUNNER_NAME_LENGTH} characters.`);
  }
  return cleaned;
}

/** Strips hidden/control characters and enforces `1..64` length on runner version strings. */
export function sanitizeVersion(raw: string): string {
  const cleaned = raw.replace(CONTROL_AND_HIDDEN_CHARS_PATTERN, '').trim();
  if (cleaned.length === 0) {
    throw new Error('Runner version must not be empty.');
  }
  if (cleaned.length > MAX_RUNNER_VERSION_LENGTH) {
    throw new Error(`Runner version must be at most ${MAX_RUNNER_VERSION_LENGTH} characters.`);
  }
  return cleaned;
}

/** Validates an outbound `lease.offer` response against {@link LeaseOfferResultSchema}. */
export function parseLeaseOfferResult(value: unknown): LeaseOfferResult | null {
  return Value.Check(LeaseOfferResultSchema, value) ? (value as LeaseOfferResult) : null;
}

/** Validates an outbound `{ ok: true }` response against {@link OkResultSchema}. */
export function parseOkResult(value: unknown): OkResult | null {
  return Value.Check(OkResultSchema, value) ? (value as OkResult) : null;
}
