import { createHash } from 'node:crypto';
import {
  MAX_EVENT_ID_CHARS,
  MAX_SDK_TYPE_CHARS,
  MAX_SHELL_OUTPUT_CHUNKS_PER_TOOL,
  MAX_TITLE_CHARS,
  MAX_UNKNOWN_TOP_LEVEL_KEYS,
  SHELL_OUTPUT_FLUSH_CHARS,
  SHELL_OUTPUT_FLUSH_MS,
} from './constants.js';
import {
  asString,
  clampString,
  extractKnownSdkEvent,
  extractSafeScalars,
  isPlainRecord,
  parseTimestamp,
  type ToolCallTracker,
} from './payload-extractors.js';
import { fitActivityPayload, MAX_ACTIVITY_PAYLOAD_JSON_CHARS, redactSecrets } from '../../../core/security/activity-redact.js';
import {
  createShellOutputCoalescer,
  deriveSdkEventId,
  SDK_EVENT_CLASSIFICATIONS,
  type BuildNormalizedEventFn,
  type RawSdkEvent,
  type SdkEventRule,
} from './sdk-catalog.js';
import type { ActivityEventInput } from './types.js';

export {
  MAX_SHELL_OUTPUT_CHUNKS_PER_TOOL,
  SDK_EVENT_CLASSIFICATIONS,
  SHELL_OUTPUT_FLUSH_CHARS,
  SHELL_OUTPUT_FLUSH_MS,
  type RawSdkEvent,
  type SdkEventRule,
};

/** Configuration options for {@link createSdkEventNormalizer}. */
export interface SdkEventNormalizerOptions {
  runId: string;
  sessionRowId: string;
  pieceId: string | null;
  runtimeSource: 'factory_managed' | 'byoc';
  knownSecrets?: (() => readonly string[]) | undefined;
  now?: (() => number) | undefined;
}

/** Stateful per-session Copilot SDK event normalizer with shell coalescing and secret scrubbing. */
export interface SdkEventNormalizer {
  ingest(event: RawSdkEvent): ActivityEventInput[];
  flush(): ActivityEventInput[];
  flushExpired(atMs?: number): ActivityEventInput[];
  nextFlushDelayMs(atMs?: number): number | null;
  isDuplicateCoalesced(event: RawSdkEvent): boolean;
}

/** Creates a stateful Copilot SDK event normalizer for a single `factory_managed` or `byoc` session. */
export function createSdkEventNormalizer(options: SdkEventNormalizerOptions): SdkEventNormalizer {
  const now = options.now ?? (() => Date.now());
  const subagentToolCallIds = new Set<string>();
  const activeSubagentByAgentId = new Map<string, string>();
  const tracker: ToolCallTracker = {
    toolNameByCallId: new Map(),
    toolStartedAtByCallId: new Map(),
    toolParentByCallId: new Map(),
    shellChunkCounts: new Map(),
    shellStreamCarry: new Map(),
  };
  let fallbackCounter = 0;

  const getSecrets = (): readonly string[] | undefined => options.knownSecrets?.();

  function makeFallbackEventId(sdkType: string, timestamp: string | undefined): string {
    fallbackCounter += 1;
    const digest = createHash('sha256')
      .update(`${options.sessionRowId}:${sdkType}:${timestamp ?? ''}:${fallbackCounter}`)
      .digest('hex')
      .slice(0, 24);
    return `sdk:${digest}`;
  }

  function resolveParentEventId(
    event: RawSdkEvent,
    data: Record<string, unknown>,
    selfEventId: string,
  ): string | null {
    const parentToolCallId = asString(data['parentToolCallId']);
    if (parentToolCallId) {
      const candidate = clampString(
        subagentToolCallIds.has(parentToolCallId)
          ? `subagent:${parentToolCallId}`
          : `tool:${parentToolCallId}`,
        MAX_EVENT_ID_CHARS,
      );
      return candidate === selfEventId ? null : candidate;
    }
    const agentId = asString(event.agentId);
    if (agentId) {
      const subToolCallId = activeSubagentByAgentId.get(agentId);
      if (subToolCallId) {
        const candidate = clampString(`subagent:${subToolCallId}`, MAX_EVENT_ID_CHARS);
        return candidate === selfEventId ? null : candidate;
      }
    }
    const toolCallId = asString(data['toolCallId']);
    if (toolCallId) {
      const inherited = tracker.toolParentByCallId.get(toolCallId);
      if (inherited && inherited !== selfEventId) return inherited;
    }
    return null;
  }

  function boundedVersionKey(raw: string): string {
    if (raw.length <= MAX_EVENT_ID_CHARS) return raw;
    const digest = createHash('sha256').update(raw).digest('hex').slice(0, 24);
    return `${raw.slice(0, MAX_EVENT_ID_CHARS - 25)}:${digest}`;
  }

  function makeDeliverySourceVersion(sdkType: string, rawEventId: string | undefined): string | null {
    const trimmedId = rawEventId?.trim();
    if (!trimmedId) return null;
    return boundedVersionKey(`sdk:${options.sessionRowId}:${sdkType}:${trimmedId}`);
  }

  const buildEvent: BuildNormalizedEventFn = (params) => {
    const trimmedSdkType = params.sdkType.trim();
    const safeSdkType = clampString(trimmedSdkType || 'unknown', MAX_SDK_TYPE_CHARS);
    const redactedTitle = redactSecrets(params.title, params.secrets).trim();
    const safeTitle = clampString(
      redactedTitle || trimmedSdkType || 'Activity event',
      MAX_TITLE_CHARS,
    );
    return {
      runId: options.runId,
      pieceId: options.pieceId,
      sessionRowId: options.sessionRowId,
      runtimeSource: options.runtimeSource,
      eventId: clampString(params.eventId, MAX_EVENT_ID_CHARS),
      ...(params.sourceVersion !== undefined ? { sourceVersion: params.sourceVersion } : {}),
      parentEventId: params.parentEventId,
      sdkType: safeSdkType,
      category: params.category,
      level: params.level,
      status: params.status,
      title: safeTitle,
      payload: fitActivityPayload(params.payload, MAX_ACTIVITY_PAYLOAD_JSON_CHARS, params.secrets),
      occurredAt: params.occurredAt,
    };
  };

  const coalescer = createShellOutputCoalescer({
    sessionRowId: options.sessionRowId,
    now,
    getSecrets,
    shellChunkCounts: tracker.shellChunkCounts,
    shellStreamCarry: tracker.shellStreamCarry,
    resolveParentEventId,
    boundedVersionKey,
    buildEvent,
  });

  return {
    ingest(event: RawSdkEvent): ActivityEventInput[] {
      const secrets = getSecrets();
      let sdkType = 'unknown';
      let occurredAt = now();
      let safeRawId: string | undefined;
      let safeRawTimestamp: string | undefined;

      try {
        if (event === null || typeof event !== 'object') throw new TypeError('Invalid SDK event');
        const rawType = event.type;
        sdkType =
          typeof rawType === 'string' && rawType.trim().length > 0 ? rawType.trim() : 'unknown';
        const rule = SDK_EVENT_CLASSIFICATIONS[sdkType];
        if (rule?.drop) return [];

        if (typeof event.timestamp === 'string') safeRawTimestamp = event.timestamp;
        occurredAt = parseTimestamp(event.timestamp, occurredAt);
        const rawId = asString(event.id);
        if (rawId) safeRawId = rawId;

        const data: Record<string, unknown> = isPlainRecord(event.data) ? event.data : {};
        if (rule?.coalesce) return coalescer.ingestChunk(sdkType, event, data, occurredAt);

        const out: ActivityEventInput[] = [];
        if (sdkType === 'tool.execution_complete') {
          const tcId = asString(data['toolCallId']);
          if (tcId) {
            const flushed = coalescer.flushForToolCall(tcId);
            if (flushed) out.push(flushed);
          }
        }

        const eventId = deriveSdkEventId(sdkType, event, data, makeFallbackEventId);
        const parentEventId = resolveParentEventId(event, data, eventId);

        if (sdkType === 'subagent.started') {
          const tcId = asString(data['toolCallId']);
          if (tcId) {
            subagentToolCallIds.add(tcId);
            const agentId = asString(event.agentId);
            if (agentId) activeSubagentByAgentId.set(agentId, tcId);
          }
        } else if (sdkType === 'subagent.completed' || sdkType === 'subagent.failed') {
          const tcId = asString(data['toolCallId']);
          const agentId = asString(event.agentId);
          if (agentId && tcId && activeSubagentByAgentId.get(agentId) === tcId) {
            activeSubagentByAgentId.delete(agentId);
          }
        } else if (sdkType === 'tool.execution_start' && parentEventId) {
          const tcId = asString(data['toolCallId']);
          if (tcId) tracker.toolParentByCallId.set(tcId, parentEventId);
        }

        const deliverySourceVersion = makeDeliverySourceVersion(sdkType, safeRawId);
        if (!rule) {
          out.push(
            buildEvent({
              eventId,
              sourceVersion: deliverySourceVersion,
              parentEventId,
              sdkType,
              category: 'other',
              level: 4,
              status: 'info',
              title: sdkType,
              payload: {
                ...extractSafeScalars(data),
                rawType: sdkType,
                topLevelKeys: Object.keys(data).slice(0, MAX_UNKNOWN_TOP_LEVEL_KEYS),
              },
              occurredAt,
              secrets,
            }),
          );
          return out;
        }

        const extracted = extractKnownSdkEvent(sdkType, rule, data, occurredAt, secrets, tracker);
        out.push(
          buildEvent({
            eventId,
            sourceVersion: deliverySourceVersion,
            parentEventId,
            sdkType,
            category: rule.category,
            level: extracted.level,
            status: extracted.status,
            title: extracted.title,
            payload: extracted.payload,
            occurredAt,
            secrets,
          }),
        );
        return out;
      } catch {
        let fallbackRawId = safeRawId;
        if (fallbackRawId === undefined && event !== null && typeof event === 'object') {
          try {
            fallbackRawId = asString(event.id);
          } catch {
            fallbackRawId = undefined;
          }
        }
        const fallbackId = fallbackRawId
          ? clampString(`sdk:${fallbackRawId}`, MAX_EVENT_ID_CHARS)
          : makeFallbackEventId(sdkType, safeRawTimestamp);
        return [
          buildEvent({
            eventId: fallbackId,
            sourceVersion: makeDeliverySourceVersion(sdkType, fallbackRawId),
            parentEventId: null,
            sdkType,
            category: 'other',
            level: 4,
            status: 'info',
            title: sdkType,
            payload: { rawType: sdkType, normalizationError: true },
            occurredAt,
            secrets,
          }),
        ];
      }
    },

    flush(): ActivityEventInput[] {
      return coalescer.flushAll();
    },

    flushExpired(atMs?: number): ActivityEventInput[] {
      return coalescer.flushExpired(atMs ?? now());
    },

    nextFlushDelayMs(atMs?: number): number | null {
      return coalescer.nextFlushDelayMs(atMs ?? now());
    },

    isDuplicateCoalesced(event: RawSdkEvent): boolean {
      const sdkType = typeof event.type === 'string' ? event.type.trim() : '';
      if (sdkType !== 'tool.shell_output' && sdkType !== 'tool.execution_partial_result') {
        return false;
      }
      const data = isPlainRecord(event.data) ? event.data : {};
      return coalescer.isDuplicate(sdkType, event, data);
    },
  };
}
