import { createHash, randomUUID } from 'node:crypto';
import { trace } from '@opentelemetry/api';
import { ApiFailure } from '../../core/http/problems.js';
import { createGuardedTransport, type HttpTransport } from '../../core/security/network-guard.js';
import { domainOperation } from '../../core/telemetry/domain.js';
import { logEvent } from '../../core/telemetry/logger.js';
import type { BlobChunk, RunLoadoutRole, RunLoadoutStore } from '../loadouts/module.js';
import type { McpServerStore } from '../mcp-servers/module.js';
import type { ToolCallOutcome, ToolCallResult } from '../runners/types.js';
import {
  buildToolAuditEntry,
  recordToolAudit,
  sanitizeErrorMessage,
  scrubSecrets,
  toAuditOutcome,
  type ToolAuditEntry,
  type ToolAuditOutcome,
  type ToolAuditSink,
} from './audit.js';
import {
  DEFAULT_MCP_CALL_ID_TTL_MS,
  DEFAULT_MCP_CALL_TIMEOUT_MS,
  DEFAULT_MCP_IDLE_TIMEOUT_MS,
  DEFAULT_MCP_INIT_TIMEOUT_MS,
  DEFAULT_MCP_INLINE_MAX_BYTES,
  DEFAULT_MCP_MAX_CALLS_PER_RUN_PER_MINUTE,
  DEFAULT_MCP_MAX_CONCURRENT_PER_SESSION,
  DEFAULT_MCP_MAX_LISTED_TOOLS,
  DEFAULT_MCP_MAX_LISTING_PAGES,
  DEFAULT_MCP_MAX_RESULT_BYTES,
  DEFAULT_MCP_RESULT_BLOB_TTL_MS,
  MCP_MAX_BLOB_CHUNK_BYTES,
  MCP_RATE_WINDOW_MS,
} from './constants.js';
import { createRemoteMcpClient, RemoteMcpError, type RemoteMcpClient } from './remote-client.js';

export {
  buildToolAuditEntry,
  recordToolAudit,
  sanitizeErrorMessage,
  scrubSecrets,
  toAuditOutcome,
  type ToolAuditEntry,
  type ToolAuditOutcome,
  type ToolAuditSink,
};

/** Result payload returned by {@link McpGateway.callTool}. */
export type McpToolCallResult = ToolCallResult;

/** Invocation context for an inbound BYOC MCP `tool.call` routed through {@link McpGateway}. */
export interface McpToolCallContext {
  runId: string;
  sessionRowId: string;
  leaseId: string;
  role: RunLoadoutRole;
  callId: string;
  tool: string;
  arguments: Record<string, unknown>;
}

/** Tool catalog drift summary emitted when a remote MCP server's live definitions differ from pinned hashes. */
export interface ToolChangeDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

/** Optional limit overrides for {@link createMcpGateway}. */
export interface McpGatewayLimits {
  callTimeoutMs?: number;
  initTimeoutMs?: number;
  maxResultBytes?: number;
  inlineMaxBytes?: number;
  maxConcurrentPerSession?: number;
  maxCallsPerRunPerMinute?: number;
  callIdTtlMs?: number;
  idleClientTtlMs?: number;
  resultBlobTtlMs?: number;
  maxListingPages?: number;
  maxListedTools?: number;
}

/** Configuration dependencies for {@link createMcpGateway}. */
export interface McpGatewayDeps {
  runLoadouts: Pick<RunLoadoutStore, 'findPinnedMcpTool'>;
  servers: Pick<McpServerStore, 'gatewayServerVersion' | 'recordGatewayListing'>;
  isRunActive: (runId: string) => boolean;
  auditSink?: ToolAuditSink;
  onToolChanged?: (runId: string, serverName: string, diff: ToolChangeDiff) => void;
  onToolActivity?: (entry: ToolAuditEntry) => void;
  transport?: HttpTransport;
  now?: () => number;
  newId?: () => string;
  limits?: McpGatewayLimits;
}

/** SQL-free remote HTTPS MCP gateway enforcing pinned loadouts, schema hashes, rate/concurrency caps, and secret scrubbing. */
export interface McpGateway {
  callTool(ctx: McpToolCallContext): Promise<McpToolCallResult>;
  readResultBlobChunk(leaseId: string, sha256: string, offset: number, length: number): BlobChunk | null;
  closeForRun(runId: string): void;
  closeAll(): void;
}

interface HeldResultBlob {
  runId: string;
  leaseId: string;
  sha256: string;
  content: Buffer;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

interface ResolvedLimits {
  callTimeoutMs: number;
  initTimeoutMs: number;
  maxResultBytes: number;
  inlineMaxBytes: number;
  maxConcurrentPerSession: number;
  maxCallsPerRunPerMinute: number;
  callIdTtlMs: number;
  idleClientTtlMs: number;
  resultBlobTtlMs: number;
  maxListingPages: number;
  maxListedTools: number;
}

const DEFAULT_LIMITS: ResolvedLimits = {
  callTimeoutMs: DEFAULT_MCP_CALL_TIMEOUT_MS,
  initTimeoutMs: DEFAULT_MCP_INIT_TIMEOUT_MS,
  maxResultBytes: DEFAULT_MCP_MAX_RESULT_BYTES,
  inlineMaxBytes: DEFAULT_MCP_INLINE_MAX_BYTES,
  maxConcurrentPerSession: DEFAULT_MCP_MAX_CONCURRENT_PER_SESSION,
  maxCallsPerRunPerMinute: DEFAULT_MCP_MAX_CALLS_PER_RUN_PER_MINUTE,
  callIdTtlMs: DEFAULT_MCP_CALL_ID_TTL_MS,
  idleClientTtlMs: DEFAULT_MCP_IDLE_TIMEOUT_MS,
  resultBlobTtlMs: DEFAULT_MCP_RESULT_BLOB_TTL_MS,
  maxListingPages: DEFAULT_MCP_MAX_LISTING_PAGES,
  maxListedTools: DEFAULT_MCP_MAX_LISTED_TOOLS,
};

function resolveLimits(overrides: McpGatewayLimits | undefined): ResolvedLimits {
  const merged: ResolvedLimits = { ...DEFAULT_LIMITS, ...overrides };
  for (const [key, value] of Object.entries(merged)) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new RangeError(`MCP gateway limit ${key} must be a positive integer.`);
    }
  }
  return merged;
}

/**
 * Constructs the SQL-free `mcp-gateway` module executing authorized BYOC remote HTTPS MCP tool calls
 * and persisting metadata-only audit entries via `runners`'s {@link ToolAuditSink} port.
 */
export function createMcpGateway(deps: McpGatewayDeps): McpGateway {
  const {
    runLoadouts,
    servers,
    isRunActive,
    auditSink,
    onToolChanged,
    onToolActivity,
    transport = createGuardedTransport(),
    now = Date.now,
    newId = randomUUID,
  } = deps;
  const limits = resolveLimits(deps.limits);

  const seenCallIds = new Map<string, { runId: string; calls: Map<string, number> }>();
  const inFlightBySession = new Map<string, number>();
  const runCallTimestamps = new Map<string, number[]>();
  const clients = new Map<string, { runId: string; client: RemoteMcpClient }>();
  const reportedToolChanges = new Set<string>();
  const resultBlobs = new Map<string, HeldResultBlob>();

  const clientKey = (runId: string, serverId: string, serverVersion: number) =>
    `${runId}:${serverId}:${serverVersion}`;
  const blobKey = (leaseId: string, sha256: string) => `${leaseId}:${sha256}`;

  function finish(
    ctx: McpToolCallContext,
    startedAt: number,
    requestBytes: number,
    serverId: string,
    result: McpToolCallResult,
    responseBytes: number,
  ): McpToolCallResult {
    const occurredAt = now();
    const span = trace.getActiveSpan();
    if (span) {
      span.setAttribute('mcp.outcome', result.outcome);
      if (result.code) span.setAttribute('reason.code', result.code);
    }
    if (result.outcome === 'refused') {
      logEvent('warn', 'BYOC_MCP_TOOL_REFUSED', {
        'run.id': ctx.runId,
        'session.row_id': ctx.sessionRowId,
        'session.role': ctx.role,
        ...(serverId !== 'unknown' ? { 'mcp.id': serverId } : {}),
        'mcp.outcome': result.outcome,
        ...(result.code ? { 'reason.code': result.code } : {}),
      });
    }
    const entry = recordToolAudit(auditSink, {
      id: newId(),
      runId: ctx.runId,
      sessionRowId: ctx.sessionRowId,
      role: ctx.role,
      serverId,
      toolName: ctx.tool,
      outcome: toAuditOutcome(result.outcome, result.code),
      errorCode: result.code ?? null,
      durationMs: Math.max(0, occurredAt - startedAt),
      requestBytes,
      responseBytes,
      occurredAt,
    });
    onToolActivity?.(entry);
    return result;
  }

  function deleteBlob(key: string): void {
    const held = resultBlobs.get(key);
    if (!held) return;
    clearTimeout(held.timer);
    resultBlobs.delete(key);
  }

  function storeResultBlob(runId: string, leaseId: string, content: Buffer): { sha256: string; size: number } {
    const sha256 = createHash('sha256').update(content).digest('hex');
    const key = blobKey(leaseId, sha256);
    deleteBlob(key);
    const expiresAt = now() + limits.resultBlobTtlMs;
    const timer = setTimeout(() => {
      resultBlobs.delete(key);
    }, limits.resultBlobTtlMs);
    timer.unref();
    resultBlobs.set(key, { runId, leaseId, sha256, content, expiresAt, timer });
    return { sha256, size: content.length };
  }

  function checkAndRecordCallId(runId: string, sessionRowId: string, callId: string, at: number): boolean {
    let entry = seenCallIds.get(sessionRowId);
    if (!entry) {
      entry = { runId, calls: new Map<string, number>() };
      seenCallIds.set(sessionRowId, entry);
    }
    for (const [existingId, ts] of entry.calls) {
      if (at - ts >= limits.callIdTtlMs) entry.calls.delete(existingId);
    }
    if (entry.calls.has(callId)) return false;
    entry.calls.set(callId, at);
    return true;
  }

  function acquireRateLimit(runId: string, at: number): boolean {
    const prev = runCallTimestamps.get(runId) ?? [];
    const recent = prev.filter((ts) => at - ts < MCP_RATE_WINDOW_MS);
    if (recent.length >= limits.maxCallsPerRunPerMinute) {
      runCallTimestamps.set(runId, recent);
      return false;
    }
    recent.push(at);
    runCallTimestamps.set(runId, recent);
    return true;
  }

  function evictClient(key: string): void {
    const entry = clients.get(key)!;
    clients.delete(key);
    entry.client.close();
  }

  async function executeToolCall(ctx: McpToolCallContext): Promise<McpToolCallResult> {
    const startedAt = now();
    const requestBytes = Buffer.byteLength(JSON.stringify(ctx.arguments), 'utf8');

    // Step 2: Run must be active.
    if (!isRunActive(ctx.runId)) {
      return finish(ctx, startedAt, requestBytes, 'unknown', {
        callId: ctx.callId,
        outcome: 'refused',
        code: 'RUN_NOT_ACTIVE',
        message: 'Run is not active.',
      }, 0);
    }

    // Step 3: callId deduplication per session (10-minute window).
    if (!checkAndRecordCallId(ctx.runId, ctx.sessionRowId, ctx.callId, startedAt)) {
      return finish(ctx, startedAt, requestBytes, 'unknown', {
        callId: ctx.callId,
        outcome: 'refused',
        code: 'DUPLICATE_CALL',
        message: 'Duplicate MCP tool callId.',
      }, 0);
    }

    // Step 4: Pinned allowlist lookup (never parse the delivered tool name).
    const pinned = runLoadouts.findPinnedMcpTool(ctx.runId, ctx.role, ctx.tool);
    if (!pinned) {
      return finish(ctx, startedAt, requestBytes, 'unknown', {
        callId: ctx.callId,
        outcome: 'refused',
        code: 'TOOL_NOT_ALLOWED',
        message: 'Tool is not in the pinned loadout for this role.',
      }, 0);
    }

    // Step 5: Concurrency (< 4 per session) and rate (< 60 per minute per run).
    const inFlight = inFlightBySession.get(ctx.sessionRowId) ?? 0;
    if (inFlight >= limits.maxConcurrentPerSession) {
      return finish(ctx, startedAt, requestBytes, pinned.serverId, {
        callId: ctx.callId,
        outcome: 'refused',
        code: 'CONCURRENCY_LIMITED',
        message: 'Too many concurrent MCP tool calls for this session.',
      }, 0);
    }
    if (!acquireRateLimit(ctx.runId, startedAt)) {
      return finish(ctx, startedAt, requestBytes, pinned.serverId, {
        callId: ctx.callId,
        outcome: 'refused',
        code: 'RATE_LIMITED',
        message: 'MCP tool call rate limit exceeded for this run.',
      }, 0);
    }

    inFlightBySession.set(ctx.sessionRowId, inFlight + 1);
    try {
      // Step 6: Server transport & vault secret readiness check.
      let server;
      try {
        server = servers.gatewayServerVersion(pinned.serverId, pinned.serverVersion);
      } catch (error) {
        if (error instanceof ApiFailure && error.code === 'INVALID_SERVER') {
          return finish(ctx, startedAt, requestBytes, pinned.serverId, {
            callId: ctx.callId,
            outcome: 'refused',
            code: 'HEADER_INVALID',
            message: 'Resolved MCP server header value is invalid.',
          }, 0);
        }
        throw error;
      }
      if (!server) {
        return finish(ctx, startedAt, requestBytes, pinned.serverId, {
          callId: ctx.callId,
          outcome: 'refused',
          code: 'TOOL_NOT_ALLOWED',
          message: 'Pinned MCP server version is no longer available.',
        }, 0);
      }
      if (server.transport === 'local') {
        return finish(ctx, startedAt, requestBytes, pinned.serverId, {
          callId: ctx.callId,
          outcome: 'refused',
          code: 'SANDBOX_UNAVAILABLE',
          message: 'Local stdio MCP servers are unavailable until process isolation is enabled.',
        }, 0);
      }
      if (server.transport !== 'http' || server.url === undefined) {
        return finish(ctx, startedAt, requestBytes, pinned.serverId, {
          callId: ctx.callId,
          outcome: 'refused',
          code: 'TOOL_NOT_ALLOWED',
          message: 'MCP server transport is not supported by the gateway.',
        }, 0);
      }
      if (server.secretProblem !== null) {
        const message = server.secretProblem.code === 'SECRET_UNSET'
          ? 'A required MCP server secret is not set.'
          : 'A required MCP server secret is not confirmed for the server target.';
        return finish(ctx, startedAt, requestBytes, pinned.serverId, {
          callId: ctx.callId,
          outcome: 'refused',
          code: server.secretProblem.code,
          message,
        }, 0);
      }

      // Step 7: Open/reuse guarded Streamable HTTP client and verify live schema hash.
      const key = clientKey(ctx.runId, pinned.serverId, pinned.serverVersion);
      const existing = clients.get(key);
      let client: RemoteMcpClient;
      if (
        existing &&
        !existing.client.isClosed() &&
        now() - existing.client.getLastUsedAt() < limits.idleClientTtlMs
      ) {
        client = existing.client;
      } else {
        if (existing) evictClient(key);
        client = createRemoteMcpClient({
          url: server.url,
          headers: server.headers!,
          secretValues: server.secretValues,
          timeoutMs: server.timeoutMs,
          transport,
          initTimeoutMs: limits.initTimeoutMs,
          callTimeoutMs: limits.callTimeoutMs,
          idleTimeoutMs: limits.idleClientTtlMs,
          maxResultBytes: limits.maxResultBytes,
          maxListingPages: limits.maxListingPages,
          maxListedTools: limits.maxListedTools,
          now,
          onIdle: () => {
            if (clients.get(key)?.client === client) clients.delete(key);
          },
        });
        clients.set(key, { runId: ctx.runId, client });
      }

      try {
        await client.ensureInitialized();
      } catch (error) {
        if (clients.get(key)?.client === client) evictClient(key);
        const remoteErr = error as RemoteMcpError;
        return finish(ctx, startedAt, requestBytes, pinned.serverId, {
          callId: ctx.callId,
          outcome: 'failed',
          code: remoteErr.code,
          message: remoteErr.message,
        }, 0);
      }

      const liveDef = client.getLiveDefinition(pinned.serverToolName);
      if (!liveDef || liveDef.definitionHash !== pinned.schemaHash) {
        if (!reportedToolChanges.has(key)) {
          reportedToolChanges.add(key);
          let diff: ToolChangeDiff = {
            added: [],
            removed: liveDef ? [] : [pinned.serverToolName],
            changed: liveDef ? [pinned.serverToolName] : [],
          };
          try {
            const recorded = servers.recordGatewayListing(
              pinned.serverId,
              pinned.serverVersion,
              client.getListedTools(),
            );
            if (
              recorded &&
              (recorded.diff.added.length > 0 ||
                recorded.diff.removed.length > 0 ||
                recorded.diff.changed.length > 0)
            ) {
              diff = recorded.diff;
            }
          } catch {
            // Listing persistence failure must not bypass the TOOL_CHANGED refusal.
          }
          logEvent('warn', 'BYOC_MCP_TOOL_CHANGED', {
            'run.id': ctx.runId,
            'session.row_id': ctx.sessionRowId,
            'session.role': ctx.role,
            'mcp.id': pinned.serverId,
            'mcp.outcome': 'refused',
            'reason.code': 'TOOL_CHANGED',
          });
          onToolChanged?.(ctx.runId, server.serverName, diff);
        }
        return finish(ctx, startedAt, requestBytes, pinned.serverId, {
          callId: ctx.callId,
          outcome: 'refused',
          code: 'TOOL_CHANGED',
          message: 'Live MCP tool definition no longer matches the pinned schema hash.',
        }, 0);
      }

      // Execute tools/call with 60s timeout and 1 MiB cap.
      let reply;
      try {
        reply = await client.callTool(pinned.serverToolName, ctx.arguments);
      } catch (error) {
        const remoteErr = error as RemoteMcpError;
        return finish(ctx, startedAt, requestBytes, pinned.serverId, {
          callId: ctx.callId,
          outcome: 'failed',
          code: remoteErr.code,
          message: remoteErr.message,
        }, 0);
      }

      const payload = reply.structuredContent !== undefined
        ? { content: reply.content, structuredContent: reply.structuredContent }
        : { content: reply.content };
      const payloadBytes = Buffer.from(JSON.stringify(payload), 'utf8');
      const responseBytes = payloadBytes.length;

      if (responseBytes > limits.maxResultBytes) {
        return finish(ctx, startedAt, requestBytes, pinned.serverId, {
          callId: ctx.callId,
          outcome: 'failed',
          code: 'RESULT_TOO_LARGE',
          message: 'MCP tool result exceeded the 1 MiB limit.',
        }, responseBytes);
      }

      const outcome: ToolCallOutcome = reply.isError ? 'tool_error' : 'ok';
      if (responseBytes > limits.inlineMaxBytes) {
        const resultBlob = storeResultBlob(ctx.runId, ctx.leaseId, payloadBytes);
        return finish(ctx, startedAt, requestBytes, pinned.serverId, {
          callId: ctx.callId,
          outcome,
          resultBlob,
        }, responseBytes);
      }

      return finish(ctx, startedAt, requestBytes, pinned.serverId, {
        callId: ctx.callId,
        outcome,
        content: reply.content,
        ...(reply.structuredContent !== undefined && { structuredContent: reply.structuredContent }),
      }, responseBytes);
    } finally {
      const remaining = (inFlightBySession.get(ctx.sessionRowId) ?? 0) - 1;
      if (remaining <= 0) inFlightBySession.delete(ctx.sessionRowId);
      else inFlightBySession.set(ctx.sessionRowId, remaining);
    }
  }

  return {
    callTool(ctx: McpToolCallContext): Promise<McpToolCallResult> {
      return domainOperation(
        'byoc.mcp_call',
        {
          'run.id': ctx.runId,
          'session.row_id': ctx.sessionRowId,
          'session.role': ctx.role,
        },
        () => executeToolCall(ctx),
        (res) => res.outcome === 'failed',
        false,
      );
    },

    readResultBlobChunk(leaseId: string, sha256: string, offset: number, length: number): BlobChunk | null {
      if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(length) || length <= 0) return null;
      const key = blobKey(leaseId, sha256);
      const held = resultBlobs.get(key);
      if (!held) return null;
      if (now() >= held.expiresAt) {
        deleteBlob(key);
        return null;
      }
      if (offset > held.content.length) return null;
      const capped = Math.min(length, MCP_MAX_BLOB_CHUNK_BYTES);
      const end = Math.min(held.content.length, offset + capped);
      const slice = held.content.subarray(offset, end);
      return {
        dataBase64: slice.toString('base64'),
        totalSize: held.content.length,
        eof: end >= held.content.length,
      };
    },

    closeForRun(runId: string): void {
      for (const [key, entry] of [...clients]) {
        if (entry.runId === runId) evictClient(key);
      }
      for (const [sessionRowId, entry] of [...seenCallIds]) {
        if (entry.runId === runId) seenCallIds.delete(sessionRowId);
      }
      runCallTimestamps.delete(runId);
      const prefix = `${runId}:`;
      for (const key of [...reportedToolChanges]) {
        if (key.startsWith(prefix)) reportedToolChanges.delete(key);
      }
      for (const [key, held] of [...resultBlobs]) {
        if (held.runId === runId) deleteBlob(key);
      }
    },

    closeAll(): void {
      for (const key of [...clients.keys()]) evictClient(key);
      for (const key of [...resultBlobs.keys()]) deleteBlob(key);
      seenCallIds.clear();
      inFlightBySession.clear();
      runCallTimestamps.clear();
      reportedToolChanges.clear();
    },
  };
}
