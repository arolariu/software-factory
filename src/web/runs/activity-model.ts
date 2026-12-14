import type { ApiDto } from '../../shared/api/schemas.js';

export type ActivityLevelName = ApiDto<'runActivityLevel'>;
export type ActivityCategory = ApiDto<'runActivityCategory'>;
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

const LEVEL_RANK: Readonly<Record<ActivityLevelName, number>> = {
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
  trace: 5,
};

const TERMINAL_STATUSES: ReadonlySet<ActivityStatus> = new Set([
  'succeeded',
  'failed',
  'denied',
  'cancelled',
]);

const PROGRESS_SDK_TYPES: ReadonlySet<string> = new Set([
  'tool.shell_output',
  'tool.execution_partial_result',
  'tool.execution_progress',
  'hook.progress',
]);

function mergePayloads(events: readonly ApiDto<'runActivityEvent'>[]): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const ev of events) {
    for (const [key, value] of Object.entries(ev.payload)) {
      if (value !== undefined) merged[key] = value;
    }
  }
  return merged;
}

function findLastTerminal(
  events: readonly ApiDto<'runActivityEvent'>[],
): ApiDto<'runActivityEvent'> | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (TERMINAL_STATUSES.has(ev.status)) return ev;
  }
  return undefined;
}

function resolveTitle(
  events: readonly ApiDto<'runActivityEvent'>[],
  terminal: ApiDto<'runActivityEvent'> | undefined,
): string {
  if (terminal && terminal.title.length > 0) return terminal.title;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (!PROGRESS_SDK_TYPES.has(ev.sdkType) && ev.title.length > 0) return ev.title;
  }
  return events[events.length - 1]!.title;
}

function resolveMostSevereLevel(events: readonly ApiDto<'runActivityEvent'>[]): ActivityLevelName {
  let best = events[0]!.level;
  let bestRank = LEVEL_RANK[best];
  for (let i = 1; i < events.length; i += 1) {
    const candidate = events[i]!.level;
    const rank = LEVEL_RANK[candidate];
    if (rank < bestRank) {
      best = candidate;
      bestRank = rank;
    }
  }
  return best;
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
  const last = rawEvents[rawEvents.length - 1]!;
  const terminal = findLastTerminal(rawEvents);
  const status: ActivityStatus = terminal ? terminal.status : last.status;
  const endedAt =
    rawEvents.length > 1 && status !== 'running'
      ? (terminal ? terminal.occurredAt : last.occurredAt)
      : null;
  const payload = mergePayloads(rawEvents);

  let parentEventId: string | null = null;
  let pieceId: string | null = null;
  let sessionRowId: string | null = null;
  for (const ev of rawEvents) {
    if (parentEventId === null && ev.parentEventId !== null) parentEventId = ev.parentEventId;
    if (pieceId === null && ev.pieceId !== null) pieceId = ev.pieceId;
    if (sessionRowId === null && ev.sessionRowId !== null) sessionRowId = ev.sessionRowId;
  }

  return {
    key,
    eventId: first.eventId,
    parentEventId,
    firstSeq: first.seq,
    lastSeq: last.seq,
    startedAt: first.occurredAt,
    endedAt,
    durationMs: computeDurationMs(first.occurredAt, endedAt, payload),
    level: resolveMostSevereLevel(rawEvents),
    category: first.category,
    status,
    sdkType: terminal ? terminal.sdkType : last.sdkType,
    title: resolveTitle(rawEvents, terminal),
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
  const sorted = [...dedupedBySeq.values()].sort((a, b) => a.seq - b.seq);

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

  return roots;
}
