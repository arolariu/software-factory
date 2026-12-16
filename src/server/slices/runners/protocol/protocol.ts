import { createHash } from 'node:crypto';
import {
  createSdkEventNormalizer,
  type SdkEventNormalizer,
} from '../../../runs/activity/normalize.js';
import type { ActivityIngestPort } from '../../../runs/activity/types.js';
import {
  HEARTBEAT_INTERVAL_SECS,
  MAX_BLOB_CHUNK_BYTES,
  MAX_BYOC_ACTIVITY_BATCH_EVENTS,
  MAX_BYOC_NORMALIZERS,
  MAX_FRAME_BYTES,
  ONLINE_WINDOW_MS,
  PAIRING_TICKET_MAX_BYTES,
  PAIRING_TICKET_PREFIX,
  PAIRING_TTL_MS,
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
} from '../constants.js';
import type {
  ByocActivityIngestHandler,
  ByocActivityIngestResult,
  SessionActivityBatchParams,
} from '../types.js';

export {
  HEARTBEAT_INTERVAL_SECS,
  MAX_BLOB_CHUNK_BYTES,
  MAX_BYOC_ACTIVITY_BATCH_EVENTS,
  MAX_FRAME_BYTES,
  ONLINE_WINDOW_MS,
  PAIRING_TICKET_MAX_BYTES,
  PAIRING_TICKET_PREFIX,
  PAIRING_TTL_MS,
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
};

export type {
  BlobGetParams,
  BlobGetResult,
  ByocActivityIngestHandler,
  ByocActivityIngestResult,
  CommitAuthor,
  GatewayRelayUpdatedParams,
  GitChangedFile,
  GitPushedParams,
  HeartbeatParams,
  HeldSessionSummary,
  HelloParams,
  JsonRpcErrorObject,
  LeaseNotCurrentDetail,
  LeaseNotCurrentErrorData,
  LeaseOfferParams,
  LeaseOfferResult,
  LeaseRevokeParams,
  LinkAddr,
  LoadoutFileEntry,
  LoadoutGetParams,
  LoadoutGetResult,
  LoadoutManifest,
  LoadoutMcpToolEntry,
  OkResult,
  PairClaimParams,
  PairingTicketPayload,
  ParsedRpc,
  QuestionAnswerParams,
  QuestionAskParams,
  ReadoptedSession,
  RpcId,
  RunnerUnpairParams,
  SessionActivityBatchParams,
  SessionEventItem,
  SessionEventsParams,
  SessionEventsResult,
  SessionStateParams,
  TokenGetParams,
  TokenGetResult,
  TokenKind,
  TokenPurpose,
  TokenRotatedParams,
  ToolCallOutcome,
  ToolCallParams,
  ToolCallResult,
  ToolCallResultBlob,
  UsageReportParams,
  WelcomeResult,
} from '../types.js';

export {
  jsonRpcError,
  jsonRpcLeaseNotCurrentError,
  jsonRpcNotification,
  jsonRpcRequest,
  jsonRpcResult,
  leaseNotCurrentErrorData,
  parseJsonRpcMessage,
} from './frames.js';

export {
  decodePairingTicket,
  encodePairingTicket,
  LeaseOfferResultSchema,
  OkResultSchema,
  parseLeaseOfferResult,
  parseOkResult,
  sanitizeRunnerName,
  sanitizeVersion,
  SessionActivityBatchParamsSchema,
} from './validators.js';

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

/**
 * Creates a bounded LRU activity-batch normalizer and ingest handler for BYOC `session.activity_batch`
 * events, deduplicating coalesced shell/partial tool chunks and persisting unified activity rows.
 */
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
            rawData !== null &&
            typeof rawData === 'object' &&
            !Array.isArray(rawData) &&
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
          rawData !== null &&
          typeof rawData === 'object' &&
          !Array.isArray(rawData) &&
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
