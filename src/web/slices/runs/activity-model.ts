import type { RunActivityEventDto } from '../../../shared/slices/runs/schemas.js';
import {
  ACTIVITY_DETAIL_COLLAPSE_CHARS,
  ACTIVITY_DETAIL_COLLAPSE_LINES,
  PROGRESS_ACTIVITY_SDK_TYPES,
} from './constants.js';
import { formatDurationMs } from './labels.js';
import type {
  ActivityCategory,
  ActivityFilters,
  ActivityLevelName,
  ActivityStatus,
  FoldedActivityNode,
  RuntimeSource,
} from './types.js';

export type {
  ActivityCategory,
  ActivityFilters,
  ActivityLevelName,
  ActivityStatus,
  FoldedActivityNode,
  RuntimeSource,
};

/** Returns the default filter state for `RunActivityTab`. */
export function activityDefaults(): ActivityFilters {
  return {
    minLevel: 'info',
    selectedCategories: [],
    pieceFilter: null,
    viewMode: 'timeline',
    collapsed: false,
  };
}

/** Compares two activity events chronologically (`occurredAt` ascending, then `seq` ascending). */
export function compareActivityEvents(
  a: Pick<RunActivityEventDto, 'occurredAt' | 'seq'>,
  b: Pick<RunActivityEventDto, 'occurredAt' | 'seq'>,
): number {
  const aMs = Date.parse(a.occurredAt);
  const bMs = Date.parse(b.occurredAt);
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
    return aMs - bMs;
  }
  return a.seq - b.seq;
}

/** Returns a chronologically sorted copy of `events`. */
export function sortActivityEventsChronologically(
  events: readonly RunActivityEventDto[],
): RunActivityEventDto[] {
  if (events.length <= 1) return [...events];
  return [...events].sort(compareActivityEvents);
}

function compareNodes(a: FoldedActivityNode, b: FoldedActivityNode): number {
  return compareActivityEvents(
    { occurredAt: a.startedAt, seq: a.firstSeq },
    { occurredAt: b.startedAt, seq: b.firstSeq },
  );
}

function mergePayloads(events: readonly RunActivityEventDto[]): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const ev of events) {
    for (const [key, value] of Object.entries(ev.payload)) {
      if (value !== undefined) merged[key] = value;
    }
  }
  return merged;
}

function findEffectiveLatest(
  events: readonly RunActivityEventDto[],
): RunActivityEventDto {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (!PROGRESS_ACTIVITY_SDK_TYPES.has(ev.sdkType)) return ev;
  }
  return events[events.length - 1]!;
}

function resolveTitle(
  events: readonly RunActivityEventDto[],
  effective: RunActivityEventDto,
): string {
  if (effective.title.length > 0) return effective.title;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (!PROGRESS_ACTIVITY_SDK_TYPES.has(ev.sdkType) && ev.title.length > 0) return ev.title;
  }
  return events[events.length - 1]!.title;
}

function computeDurationMs(
  startedAt: string,
  endedAt: string | null,
  payload: Record<string, unknown>,
): number | null {
  const explicit = payload['durationMs'];
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit >= 0) {
    return explicit;
  }
  if (endedAt === null) return null;
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(endedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  return Math.max(0, endMs - startMs);
}

function scopedNodeKey(
  runtimeSource: RunActivityEventDto['runtimeSource'],
  sessionRowId: string | null,
  eventId: string,
): string {
  return `${runtimeSource}:${sessionRowId ?? 'run'}:${eventId}`;
}

function resolveScopedParent<T>(
  byScopedKey: ReadonlyMap<string, T>,
  node: Pick<FoldedActivityNode, 'runtimeSource' | 'sessionRowId' | 'parentEventId'>,
): T | undefined {
  if (node.parentEventId === null) return undefined;
  const exact = byScopedKey.get(
    scopedNodeKey(node.runtimeSource, node.sessionRowId, node.parentEventId),
  );
  if (exact) return exact;

  if (node.parentEventId.startsWith('tool:')) {
    const aliasId = `subagent:${node.parentEventId.slice('tool:'.length)}`;
    const aliased = byScopedKey.get(scopedNodeKey(node.runtimeSource, node.sessionRowId, aliasId));
    if (aliased) return aliased;
  } else if (node.parentEventId.startsWith('subagent:')) {
    const aliasId = `tool:${node.parentEventId.slice('subagent:'.length)}`;
    const aliased = byScopedKey.get(scopedNodeKey(node.runtimeSource, node.sessionRowId, aliasId));
    if (aliased) return aliased;
  }
  return undefined;
}

export function surroundingEvents(events: readonly RunActivityEventDto[], seq: number) {
  const ordered = sortActivityEventsChronologically([...new Map(events.map((event) => [event.seq, event])).values()]);
  const index = ordered.findIndex((event) => event.seq === seq);
  if (index < 0) return [];
  const parents = new Map(ordered.map((event) => [scopedNodeKey(event.runtimeSource, event.sessionRowId, event.eventId), event]));
  const parent = resolveScopedParent(parents, ordered[index]!);
  return ordered.filter((event, i) => event === parent || Math.abs(index - i) <= 2);
}

function foldEventGroup(rawEvents: RunActivityEventDto[], key: string): FoldedActivityNode {
  const first = rawEvents[0]!;
  const effective = findEffectiveLatest(rawEvents);
  const status: ActivityStatus = effective.status;
  const endedAt = rawEvents.length > 1 && status !== 'running' ? effective.occurredAt : null;
  const payload = mergePayloads(rawEvents);

  let parentEventId: string | null = null;
  let pieceId: string | null = null;
  let sessionRowId: string | null;
  sessionRowId = null;
  let firstSeq = first.seq;
  let lastSeq = first.seq;
  for (const ev of rawEvents) {
    if (parentEventId === null && ev.parentEventId !== null) parentEventId = ev.parentEventId;
    if (pieceId === null && ev.pieceId !== null) pieceId = ev.pieceId;
    if (sessionRowId === null && ev.sessionRowId !== null) sessionRowId = ev.sessionRowId;
    if (ev.seq < firstSeq) firstSeq = ev.seq;
    if (ev.seq > lastSeq) lastSeq = ev.seq;
  }

  return {
    key,
    eventId: first.eventId,
    parentEventId,
    firstSeq,
    lastSeq,
    startedAt: first.occurredAt,
    endedAt,
    durationMs: computeDurationMs(first.occurredAt, endedAt, payload),
    level: effective.level,
    category: first.category,
    status,
    sdkType: effective.sdkType,
    title: resolveTitle(rawEvents, effective),
    pieceId,
    sessionRowId,
    runtimeSource: first.runtimeSource,
    payload,
    rawEvents,
    children: [],
    orphanParentId: null,
  };
}

/** Folds raw `events` by `(runtimeSource, sessionRowId, eventId)` and links parent/child sub-trees. */
export function buildActivityTimeline(
  events: readonly RunActivityEventDto[],
): FoldedActivityNode[] {
  if (events.length === 0) return [];

  const dedupedBySeq = new Map<number, RunActivityEventDto>();
  for (const ev of events) {
    if (!dedupedBySeq.has(ev.seq)) {
      dedupedBySeq.set(ev.seq, ev);
    }
  }
  const sorted = [...dedupedBySeq.values()].sort(compareActivityEvents);

  const grouped = new Map<string, RunActivityEventDto[]>();
  for (const ev of sorted) {
    const groupKey = scopedNodeKey(ev.runtimeSource, ev.sessionRowId, ev.eventId);
    let list = grouped.get(groupKey);
    if (!list) {
      list = [];
      grouped.set(groupKey, list);
    }
    list.push(ev);
  }

  const nodes: FoldedActivityNode[] = [];
  const byScopedKey = new Map<string, FoldedActivityNode>();
  for (const [groupKey, rawEvents] of grouped.entries()) {
    const node = foldEventGroup(rawEvents, groupKey);
    nodes.push(node);
    byScopedKey.set(groupKey, node);
  }

  const roots: FoldedActivityNode[] = [];
  const linkedParent = new Map<string, string>();

  const createsCycle = (childKey: string, parentKey: string): boolean => {
    let cursor: string | undefined = parentKey;
    while (cursor !== undefined) {
      if (cursor === childKey) return true;
      cursor = linkedParent.get(cursor);
    }
    return false;
  };

  for (const node of nodes) {
    if (node.parentEventId === null) {
      roots.push(node);
      continue;
    }
    const parent = resolveScopedParent(byScopedKey, node);
    if (!parent) {
      node.orphanParentId = node.parentEventId;
      roots.push(node);
      continue;
    }
    if (createsCycle(node.key, parent.key)) {
      node.orphanParentId = null;
      roots.push(node);
      continue;
    }
    node.orphanParentId = null;
    linkedParent.set(node.key, parent.key);
    parent.children.push(node);
  }

  roots.sort(compareNodes);
  for (const node of nodes) {
    if (node.children.length > 1) node.children.sort(compareNodes);
  }

  return roots;
}

function formatErrorDetail(raw: unknown): string | null {
  if (typeof raw === 'string') return raw;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const err = raw as Record<string, unknown>;
  const rawCode = err['code'];
  const code = typeof rawCode === 'string' || typeof rawCode === 'number' ? String(rawCode).trim() : '';
  const message = typeof err['message'] === 'string' ? err['message'].trim() : '';
  if (code && message) return `${code}: ${message}`;
  return message || code || null;
}

/** Extracts human-readable detail text or formatted JSON from an activity event `payload`. */
export function extractActivityDetail(payload: Record<string, unknown>, title: string): string | null {
  const candidates = [
    payload['detail'],
    payload['resultSummary'],
    payload['outputSummary'],
    formatErrorDetail(payload['error']),
    payload['message'],
    payload['argumentsSummary'],
    payload['inputSummary'],
    payload['reason'],
    payload['summary'],
  ];
  const normalizedTitle = title.trim();
  for (const raw of candidates) {
    if (typeof raw === 'string' && raw.trim().length > 0 && raw.trim() !== normalizedTitle) {
      return raw;
    }
  }
  const keys = Object.keys(payload);
  if (keys.length === 0) return null;
  const isTrivialLifecycleLabelOnly =
    keys.every((k) => k === 'kind' || k === 'label' || k === 'pieceId' || k === 'mirrored') &&
    typeof payload['label'] === 'string' &&
    payload['label'].trim() === normalizedTitle;
  if (isTrivialLifecycleLabelOnly) return null;
  try {
    return JSON.stringify(payload, null, 2);
  } catch {
    return null;
  }
}

/** Returns `true` when `text` exceeds {@link ACTIVITY_DETAIL_COLLAPSE_CHARS} or {@link ACTIVITY_DETAIL_COLLAPSE_LINES}. */
export function isLargeActivityDetail(text: string): boolean {
  return (
    text.length > ACTIVITY_DETAIL_COLLAPSE_CHARS ||
    text.split('\n').length > ACTIVITY_DETAIL_COLLAPSE_LINES
  );
}

/** Truncates `text` to {@link ACTIVITY_DETAIL_COLLAPSE_LINES} lines and {@link ACTIVITY_DETAIL_COLLAPSE_CHARS} chars. */
export function previewActivityDetail(text: string): string {
  const clipped = text.split('\n').slice(0, ACTIVITY_DETAIL_COLLAPSE_LINES).join('\n');
  return clipped.length > ACTIVITY_DETAIL_COLLAPSE_CHARS
    ? `${clipped.slice(0, ACTIVITY_DETAIL_COLLAPSE_CHARS)}…`
    : clipped;
}

/** Formats status and duration metadata badge text for a {@link FoldedActivityNode}. */
export function formatActivityNodeMeta(node: FoldedActivityNode): string | null {
  const parts: string[] = [];
  if (node.status !== 'info') parts.push(node.status);
  if (node.durationMs !== null) parts.push(formatDurationMs(node.durationMs));
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** Computes the live connection status badge label and tone for `RunActivityTab`. */
export function resolveActivityBadge(input: {
  finalized: boolean;
  isMirrored: boolean;
  streamState: string;
  isTerminalRun: boolean;
}): { text: string; tone: 'muted' | 'info' | 'warn' | 'live' } {
  if (input.finalized) return { text: 'Complete', tone: 'muted' };
  if (input.isMirrored) return { text: 'Mirrored · synced snapshot', tone: 'info' };
  if (input.streamState === 'polling') return { text: 'Polling fallback', tone: 'warn' };
  if (input.isTerminalRun) return { text: 'Finalizing…', tone: 'warn' };
  if (input.streamState === 'live') return { text: 'Live', tone: 'live' };
  if (input.streamState === 'reconnecting') return { text: 'Reconnecting…', tone: 'warn' };
  if (input.streamState === 'connecting') return { text: 'Connecting…', tone: 'muted' };
  return { text: 'Waiting', tone: 'muted' };
}

