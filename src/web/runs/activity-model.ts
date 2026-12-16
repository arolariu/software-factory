import type { ApiDto } from '../../shared/api/schemas.js';

export type ActivityLevelName = ApiDto<'runActivityLevel'>;
export type ActivityCategory = ApiDto<'runActivityCategory'>;
export interface ActivityFilters {
  minLevel: ActivityLevelName;
  selectedCategories: ActivityCategory[];
  pieceFilter: string | null;
  viewMode: 'timeline' | 'raw';
  collapsed: boolean;
}

export function activityDefaults(): ActivityFilters {
  return { minLevel: 'info', selectedCategories: [], pieceFilter: null, viewMode: 'timeline', collapsed: false };
}
export type ActivityStatus = ApiDto<'runActivityStatus'>;
export type RuntimeSource = ApiDto<'runActivityEvent'>['runtimeSource'];

export interface FoldedActivityNode {
  key: string;
  eventId: string;
  parentEventId: string | null;
  firstSeq: number;
  lastSeq: number;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  level: ActivityLevelName;
  category: ActivityCategory;
  status: ActivityStatus;
  sdkType: string;
  title: string;
  pieceId: string | null;
  sessionRowId: string | null;
  runtimeSource: RuntimeSource;
  payload: Record<string, unknown>;
  rawEvents: ApiDto<'runActivityEvent'>[];
  children: FoldedActivityNode[];
  orphanParentId: string | null;
}

const PROGRESS_SDK_TYPES: ReadonlySet<string> = new Set([
  'tool.shell_output',
  'tool.execution_partial_result',
  'tool.execution_progress',
  'hook.progress',
]);

export function compareActivityEvents(
  a: Pick<ApiDto<'runActivityEvent'>, 'occurredAt' | 'seq'>,
  b: Pick<ApiDto<'runActivityEvent'>, 'occurredAt' | 'seq'>,
): number {
  const aMs = Date.parse(a.occurredAt);
  const bMs = Date.parse(b.occurredAt);
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
    return aMs - bMs;
  }
  return a.seq - b.seq;
}

export function sortActivityEventsChronologically(
  events: readonly ApiDto<'runActivityEvent'>[],
): ApiDto<'runActivityEvent'>[] {
  if (events.length <= 1) return [...events];
  return [...events].sort(compareActivityEvents);
}

function compareNodes(a: FoldedActivityNode, b: FoldedActivityNode): number {
  return compareActivityEvents(
    { occurredAt: a.startedAt, seq: a.firstSeq },
    { occurredAt: b.startedAt, seq: b.firstSeq },
  );
}

function mergePayloads(events: readonly ApiDto<'runActivityEvent'>[]): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const ev of events) {
    for (const [key, value] of Object.entries(ev.payload)) {
      if (value !== undefined) merged[key] = value;
    }
  }
  return merged;
}

function findEffectiveLatest(
  events: readonly ApiDto<'runActivityEvent'>[],
): ApiDto<'runActivityEvent'> {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (!PROGRESS_SDK_TYPES.has(ev.sdkType)) return ev;
  }
  return events[events.length - 1]!;
}

function resolveTitle(
  events: readonly ApiDto<'runActivityEvent'>[],
  effective: ApiDto<'runActivityEvent'>,
): string {
  if (effective.title.length > 0) return effective.title;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (!PROGRESS_SDK_TYPES.has(ev.sdkType) && ev.title.length > 0) return ev.title;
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
  runtimeSource: ApiDto<'runActivityEvent'>['runtimeSource'],
  sessionRowId: string | null,
  eventId: string,
): string {
  return `${runtimeSource}:${sessionRowId ?? 'run'}:${eventId}`;
}

function resolveScopedParent(
  byScopedKey: ReadonlyMap<string, FoldedActivityNode>,
  node: FoldedActivityNode,
): FoldedActivityNode | undefined {
  if (node.parentEventId === null) return undefined;
  const exact = byScopedKey.get(
    scopedNodeKey(node.runtimeSource, node.sessionRowId, node.parentEventId),
  );
  if (exact) return exact;

  // Late subagent.started adoption: children normalized before the spawn point to `tool:<id>`
  // while the spawn itself uses `subagent:<id>`.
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

function foldEventGroup(rawEvents: ApiDto<'runActivityEvent'>[], key: string): FoldedActivityNode {
  const first = rawEvents[0]!;
  const effective = findEffectiveLatest(rawEvents);
  const status: ActivityStatus = effective.status;
  const endedAt = rawEvents.length > 1 && status !== 'running' ? effective.occurredAt : null;
  const payload = mergePayloads(rawEvents);

  let parentEventId: string | null = null;
  let pieceId: string | null = null;
  let sessionRowId: string | null = null;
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

export function buildActivityTimeline(
  events: readonly ApiDto<'runActivityEvent'>[],
): FoldedActivityNode[] {
  if (events.length === 0) return [];

  const dedupedBySeq = new Map<number, ApiDto<'runActivityEvent'>>();
  for (const ev of events) {
    if (!dedupedBySeq.has(ev.seq)) {
      dedupedBySeq.set(ev.seq, ev);
    }
  }
  const sorted = [...dedupedBySeq.values()].sort(compareActivityEvents);

  const grouped = new Map<string, ApiDto<'runActivityEvent'>[]>();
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
