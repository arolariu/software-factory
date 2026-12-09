import { createHmac, timingSafeEqual } from 'node:crypto';
import { costBucketFor, type AnalyticsTimeRange } from '../../shared/analytics.js';
import type { ApiDto } from '../../shared/api/schemas.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import type { RunStore } from '../persistence/run-store.js';
import { summarizeInsights } from './insights.js';

export function createInsightsReads(deps: {
  store: Pick<RunStore, 'insightsMaterials'>;
  connections(requester: Requester): ApiDto<'connections'>;
  access(connectionId: string, requester: Requester): 'valid' | 'denied' | 'unverified';
  cursorKey: Uint8Array;
  now?: () => number;
}) {
  const mac = (payload: string) => createHmac('sha256', deps.cursorKey).update(`insights.${payload}`).digest();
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
    return JSON.stringify([requester.id, query.range, query.repoId ?? null, query.model ?? null, query.stage ?? null, query.bucket ?? null]);
  }
  function encode(filter: string, at: number, after: string) {
    const payload = Buffer.from(JSON.stringify([filter, at, after])).toString('base64url');
    return `${payload}.${mac(payload).toString('base64url')}`;
  }
  function decode(cursor: string, filter: string): { at: number; after: string } {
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
      if (!Array.isArray(value) || value.length !== 3 || value[0] !== filter ||
        !Number.isSafeInteger(value[1]) || typeof value[2] !== 'string' || value[2].length === 0) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      return { at: value[1] as number, after: value[2] };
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
      const position = query.cursor ? decode(query.cursor, filter) : { at: (deps.now ?? Date.now)(), after: '' };
      const limit = Number(query.limit ?? 30);
      const { connectionIds } = scope(requester);
      const items: ApiDto<'insightsRuns'>['items'] = [];
      summarizeInsights(deps.store, { requesterId: requester.id, connectionIds,
        ...(query.repoId !== undefined && { repoId: query.repoId }), range: query.range as AnalyticsTimeRange, now: position.at }, ({ run, allocations }) => {
        if (run.runId <= position.after || !allocations.some((row) =>
          (query.model === undefined || row.model === query.model) && (query.stage === undefined || row.stage === query.stage)) ||
          (query.bucket !== undefined && (run.credits === null || costBucketFor(run.credits).id !== query.bucket))) return;
        const index = items.findIndex((item) => item.runId > run.runId);
        items.splice(index < 0 ? items.length : index, 0, run);
        if (items.length > limit + 1) items.pop();
      });
      const hasMore = items.length > limit;
      if (hasMore) items.pop();
      return { items, nextCursor: hasMore ? encode(filter, position.at, items[items.length - 1]!.runId) : null };
    },
  };
}
