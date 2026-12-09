import { createHmac, timingSafeEqual } from 'node:crypto';
import { costBucketFor, type AnalyticsTimeRange } from '../../shared/analytics.js';
import type { ApiDto } from '../../shared/api/schemas.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import type { InsightsPosition, RunStore } from '../persistence/run-store.js';
import { summarizeInsights } from './insights.js';

export function createInsightsReads(deps: {
  store: Pick<RunStore, 'insightsMaterials' | 'insightsRevision'>;
  connections(requester: Requester): ApiDto<'connections'>;
  access(connectionId: string, requester: Requester): 'valid' | 'denied' | 'unverified';
  cursorKey: Uint8Array;
  now?: () => number;
}) {
  const mac = (payload: string) => createHmac('sha256', deps.cursorKey).update(`insights.${payload}`).digest();
  const revisionFor = (connectionIds: string[]) => createHmac('sha256', deps.cursorKey)
    .update(JSON.stringify([deps.store.insightsRevision(), connectionIds.toSorted()])).digest('base64url');
  function scope(requester: Requester) {
    const connected = deps.connections(requester).items;
    const repository = ({ id: connectionId, repoId: id, name, provider }: typeof connected[number]) =>
      ({ id, connectionId, name, provider });
    const checked = connected.filter(({ id, access }) => access === 'checked' && deps.access(id, requester) === 'valid');
    return {
      repositories: checked.map(repository),
      unchecked: connected.filter(({ access }) => access === 'unchecked').map(repository),
      connectionIds: checked.map(({ id }) => id),
    };
  }
  function identity(requester: Requester, query: ApiDto<'insightsRunsQuery'>) {
    return createHmac('sha256', deps.cursorKey).update('insights-filter.')
      .update(JSON.stringify([requester.id, query.range, query.repoId ?? null, query.model ?? null, query.stage ?? null, query.bucket ?? null]))
      .digest('base64url');
  }
  function encode(filter: string, at: number, revision: string, after: InsightsPosition) {
    const payload = Buffer.from(JSON.stringify([filter, at, revision, after])).toString('base64url');
    return `${payload}.${mac(payload).toString('base64url')}`;
  }
  function decode(cursor: string, filter: string): { at: number; revision: string; after: InsightsPosition } {
    const [payload, signature, extra] = cursor.split('.');
    if (!payload || !signature || extra !== undefined || !/^[A-Za-z0-9_-]+$/.test(payload) ||
      !/^[A-Za-z0-9_-]+$/.test(signature)) throw new ApiFailure('INVALID_REQUEST');
    const given = Buffer.from(signature, 'base64url');
    const expected = mac(payload);
    if (given.toString('base64url') !== signature || given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new ApiFailure('INVALID_REQUEST');
    }
    try {
      const value: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      if (!Array.isArray(value) || value.length !== 4 || value[0] !== filter ||
        !Number.isSafeInteger(value[1]) || typeof value[2] !== 'string' || value[2].length === 0 ||
        value[3] === null || typeof value[3] !== 'object' ||
        !['connectionId', 'repoId', 'id'].every((key) => typeof value[3][key] === 'string' && value[3][key].length > 0)) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      return { at: value[1] as number, revision: value[2], after: value[3] as InsightsPosition };
    } catch {
      throw new ApiFailure('INVALID_REQUEST');
    }
  }
  return {
    insights(requester: Requester, query: ApiDto<'insightsQuery'>): ApiDto<'insights'> {
      const { repositories, unchecked, connectionIds } = scope(requester);
      return { range: query.range, repositories, unchecked, ...summarizeInsights(deps.store, {
        requesterId: requester.id, connectionIds, ...(query.repoId !== undefined && { repoId: query.repoId }),
        range: query.range as AnalyticsTimeRange, now: (deps.now ?? Date.now)(),
      }) };
    },
    insightsRuns(requester: Requester, query: ApiDto<'insightsRunsQuery'>): ApiDto<'insightsRuns'> {
      const filter = identity(requester, query);
      const position = query.cursor ? decode(query.cursor, filter) : undefined;
      const at = position?.at ?? (deps.now ?? Date.now)();
      const limit = Number(query.limit ?? 30);
      const { connectionIds } = scope(requester);
      const revision = revisionFor(connectionIds);
      if (position && position.revision !== revision) throw new ApiFailure('SNAPSHOT_CHANGED');
      const items: ApiDto<'insightsRuns'>['items'] = [];
      let last: InsightsPosition | undefined;
      summarizeInsights(deps.store, { requesterId: requester.id, connectionIds,
        ...(query.repoId !== undefined && { repoId: query.repoId }), ...(position && { after: position.after }),
        range: query.range as AnalyticsTimeRange, now: at }, ({ run, allocations, position: rowPosition }) => {
        if (!allocations.some((row) =>
          (query.model === undefined || row.model === query.model) && (query.stage === undefined || row.stage === query.stage)) ||
          (query.bucket !== undefined && (run.credits === null || costBucketFor(run.credits).id !== query.bucket))) return;
        items.push(run);
        if (items.length <= limit) last = rowPosition;
        if (items.length > limit) return false;
        return;
      });
      if (revision !== revisionFor(connectionIds)) {
        throw new ApiFailure('SNAPSHOT_CHANGED');
      }
      const hasMore = items.length > limit;
      if (hasMore) items.pop();
      return { items, nextCursor: hasMore ? encode(filter, at, revision, last!) : null };
    },
  };
}
