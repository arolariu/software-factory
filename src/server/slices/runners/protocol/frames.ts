import Value from 'typebox/value';
import {
  MAX_FRAME_BYTES,
  RPC_INVALID_PARAMS,
  RPC_INVALID_REQUEST,
  RPC_LEASE_NOT_CURRENT,
  RPC_METHOD_NOT_FOUND,
  RPC_PARSE_ERROR,
} from '../constants.js';
import type {
  GatewayRelayUpdatedParams,
  HelloParams,
  JsonRpcErrorObject,
  LeaseNotCurrentDetail,
  LeaseNotCurrentErrorData,
  LeaseOfferParams,
  LeaseRevokeParams,
  ParsedRpc,
  QuestionAnswerParams,
  RpcId,
  SessionActivityBatchParams,
  TokenRotatedParams,
} from '../types.js';
import {
  BlobGetParamsSchema,
  GitPushedParamsSchema,
  HeartbeatParamsSchema,
  HelloParamsSchema,
  JsonRpcErrorObjectSchema,
  LoadoutGetParamsSchema,
  PairClaimParamsSchema,
  QuestionAskParamsSchema,
  RunnerUnpairParamsSchema,
  sanitizeRunnerName,
  sanitizeVersion,
  SessionActivityBatchParamsSchema,
  SessionEventsParamsSchema,
  SessionStateParamsSchema,
  TokenGetParamsSchema,
  ToolCallParamsSchema,
  UsageReportParamsSchema,
} from './validators.js';

const ALLOWED_REQUEST_ENVELOPE_KEYS = new Set(['jsonrpc', 'id', 'method', 'params']);
const ALLOWED_RESULT_ENVELOPE_KEYS = new Set(['jsonrpc', 'id', 'result']);
const ALLOWED_ERROR_ENVELOPE_KEYS = new Set(['jsonrpc', 'id', 'error']);

function isValidRpcId(value: unknown): value is RpcId {
  return (
    (typeof value === 'string' && value.length > 0 && value.length <= 256) ||
    (typeof value === 'number' && Number.isSafeInteger(value))
  );
}

function rpcError(id: RpcId | null, code: number, message: string): ParsedRpc {
  return { kind: 'error', id, code, message };
}

/**
 * Parses and strictly validates an inbound JSON-RPC 2.0 line frame from `factory-runner`,
 * returning a typed request, response, error response, or protocol error descriptor.
 */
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
        !('id' in obj) ||
        !hasValidId ||
        keys.some((key) => !ALLOWED_ERROR_ENVELOPE_KEYS.has(key)) ||
        !Value.Check(JsonRpcErrorObjectSchema, obj['error'])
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
    id === null ||
    typeof obj['method'] !== 'string' ||
    obj['method'].length === 0 ||
    keys.some((key) => !ALLOWED_REQUEST_ENVELOPE_KEYS.has(key))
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
    case 'heartbeat':
      return Value.Check(HeartbeatParamsSchema, params)
        ? { kind: 'request', id, method, params }
        : rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
    case 'runner.unpair':
      return Value.Check(RunnerUnpairParamsSchema, params)
        ? { kind: 'request', id, method, params }
        : rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
    case 'loadout.get':
      return Value.Check(LoadoutGetParamsSchema, params)
        ? { kind: 'request', id, method, params }
        : rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
    case 'blob.get':
      return Value.Check(BlobGetParamsSchema, params)
        ? { kind: 'request', id, method, params }
        : rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
    case 'token.get':
      return Value.Check(TokenGetParamsSchema, params)
        ? { kind: 'request', id, method, params }
        : rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
    case 'session.state':
      return Value.Check(SessionStateParamsSchema, params)
        ? { kind: 'request', id, method, params }
        : rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
    case 'session.events':
      return Value.Check(SessionEventsParamsSchema, params)
        ? { kind: 'request', id, method, params }
        : rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
    case 'usage.report':
      return Value.Check(UsageReportParamsSchema, params)
        ? { kind: 'request', id, method, params }
        : rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
    case 'tool.call':
      return Value.Check(ToolCallParamsSchema, params)
        ? { kind: 'request', id, method, params }
        : rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
    case 'question.ask':
      return Value.Check(QuestionAskParamsSchema, params)
        ? { kind: 'request', id, method, params }
        : rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
    case 'git.pushed':
      return Value.Check(GitPushedParamsSchema, params)
        ? { kind: 'request', id, method, params }
        : rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
    case 'session.activity_batch': {
      if (
        !Value.Check(SessionActivityBatchParamsSchema, params) ||
        params.runId.trim().length === 0 ||
        params.sessionRowId.trim().length === 0
      ) {
        return rpcError(id, RPC_INVALID_PARAMS, 'Invalid params');
      }
      return { kind: 'request', id, method, params: params as SessionActivityBatchParams };
    }
    default:
      return rpcError(id, RPC_METHOD_NOT_FOUND, 'Method not found');
  }
}

/** Builds structured `LEASE_NOT_CURRENT` error data carrying `detail`. */
export function leaseNotCurrentErrorData(detail: LeaseNotCurrentDetail): LeaseNotCurrentErrorData {
  return { code: 'LEASE_NOT_CURRENT', detail };
}

/** Serializes a JSON-RPC 2.0 `RPC_LEASE_NOT_CURRENT` (`-32010`) error response. */
export function jsonRpcLeaseNotCurrentError(
  id: RpcId | null,
  detail: LeaseNotCurrentDetail,
  message = 'Lease is not current',
): string {
  return jsonRpcError(id, RPC_LEASE_NOT_CURRENT, message, { ...leaseNotCurrentErrorData(detail) });
}

/** Serializes a typed outbound JSON-RPC 2.0 request sent to `factory-runner`. */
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

/** Serializes a JSON-RPC 2.0 success response frame. */
export function jsonRpcResult(id: RpcId, result: unknown): string {
  return JSON.stringify({ jsonrpc: '2.0', id, result });
}

/** Serializes a JSON-RPC 2.0 error response frame. */
export function jsonRpcError(
  id: RpcId | null,
  code: number,
  message: string,
  data?: Record<string, unknown>,
): string {
  const error = data !== undefined ? { code, message, data } : { code, message };
  return JSON.stringify({ jsonrpc: '2.0', id, error });
}

/** Serializes a typed outbound JSON-RPC 2.0 notification sent to `factory-runner`. */
export function jsonRpcNotification(method: 'pairing.updated', params: { state: 'needs_copilot' | 'paired' }): string;
export function jsonRpcNotification(method: 'runner.unpaired', params: { runnerId: string }): string;
export function jsonRpcNotification(method: 'token.rotated', params: TokenRotatedParams): string;
export function jsonRpcNotification(method: 'gateway.relay_updated', params: GatewayRelayUpdatedParams): string;
export function jsonRpcNotification(
  method: 'pairing.updated' | 'runner.unpaired' | 'token.rotated' | 'gateway.relay_updated',
  params:
    | { state: 'needs_copilot' | 'paired' }
    | { runnerId: string }
    | TokenRotatedParams
    | GatewayRelayUpdatedParams,
): string {
  return JSON.stringify({ jsonrpc: '2.0', method, params });
}
