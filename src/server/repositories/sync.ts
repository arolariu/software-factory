import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import Value from 'typebox/value';
import { ApiSchemas, type ApiDto, type OperationView } from '../../shared/api/schemas.js';
import { sha256Hex } from '../digest.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import { createCursorCodec } from './cursors.js';
import { createRepositoryIssueEffects } from './issue-effects.js';
import type { IssueRow, PullRequestRow, RepositoryAccess, RepositoryProvider } from './provider.js';
import { planIssueAction, type IssueActionId } from '../../shared/api/issue-actions.js';

interface Access {
  resolve(id: string, requester: Requester): RepositoryAccess | undefined;
  readGrant(id: string, requester: Requester): 'valid' | 'denied' | 'unverified';
  verify(connection: RepositoryAccess, requester: Requester): Promise<void>;
  deny(id: string, requester: Requester, generation: number): void;
  recordVerification(id: string, requester: Requester, generation: number): void;
}
interface Options {
  db: SQLite.Database;
  cursorKey: Uint8Array;
  access: Access;
  provider(connection: RepositoryAccess, requester: Requester): RepositoryProvider | Promise<RepositoryProvider>;
  now?: () => number;
  automaticSync?: RepositoryAutoSyncPolicy;
}
export interface RepositoryAutoSyncPolicy { enabled: boolean; cooldownMs: number }
type Source = 'work_items' | 'pull_requests';
type SourceResults = NonNullable<OperationView['sources']>;
type Snapshot<Row> =
  | { freshness: 'unavailable' | 'not_synced' | 'syncing'; items: null; fetchedAt: null; nextCursor: null }
  | { freshness: 'current' | 'stale'; items: Row[]; fetchedAt: string; nextCursor: string | null };
type Paging = { cursor?: string; limit?: string };
type Job = {
  id: string; connection_id: string; user_id: string; generation: number; state: OperationView['state'];
  problem_code: string | null; sources: string | null;
};
const catalog = ['work_items', 'pull_requests'] as const;
const sessionsUnavailable = { name: 'sessions', state: 'unavailable' } as const;
type SettledSources = [PromiseSettledResult<IssueRow[]>, PromiseSettledResult<PullRequestRow[]>];
const freshnessWindow = 900_000;
export const defaultRepositoryAutoSyncPolicy: Readonly<RepositoryAutoSyncPolicy> = {
  enabled: true,
  cooldownMs: 60_000,
};
const errorCode = (error: unknown) => error instanceof ApiFailure ? error.code : 'PROVIDER_ERROR';
const pageLimit = (input: { limit?: string }) => Number(input.limit ?? '50');
const automaticReason = 'unavailable';

export function parseRepositoryAutoSyncPolicy(env: Partial<Pick<NodeJS.ProcessEnv,
  'FACTORY_REPOSITORY_AUTO_SYNC' | 'FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS'>>): RepositoryAutoSyncPolicy {
  const configured = env.FACTORY_REPOSITORY_AUTO_SYNC;
  let enabled = defaultRepositoryAutoSyncPolicy.enabled;
  if (configured !== undefined) {
    if (configured === '1' || configured === 'true') enabled = true;
    else if (configured === '0' || configured === 'false') enabled = false;
    else throw new Error('FACTORY_REPOSITORY_AUTO_SYNC must be 1, true, 0, or false.');
  }
  const cooldownValue = env.FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS;
  const cooldownMs = cooldownValue === undefined
    ? defaultRepositoryAutoSyncPolicy.cooldownMs
    : Number(cooldownValue);
  if (!/^[0-9]+$/.test(cooldownValue ?? '') && cooldownValue !== undefined ||
    !Number.isSafeInteger(cooldownMs) || cooldownMs <= 0) {
    throw new Error('FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS must be a positive integer.');
  }
  return { enabled, cooldownMs };
}

export function createRepositoryService({
  db, cursorKey, access, provider, now = Date.now, automaticSync = defaultRepositoryAutoSyncPolicy,
}: Options) {
  const issueEffects = createRepositoryIssueEffects(db, now);
  const connectionLocks = new Map<string, Promise<void>>();
  const byJob = db.prepare<[string], Job>('SELECT * FROM repository_sync WHERE id=?');
  const source = db.prepare<[string, Source, number], {
    revision: string | null; fetched_at: number | null; failed: number;
  }>('SELECT revision,fetched_at,failed FROM repository_sources WHERE connection_id=? AND source=? AND generation=?');
  const sourceRows = db.prepare<[string, Source, string, number, number], { ordinal: number; payload: string }>(`
    SELECT ordinal,payload FROM repository_rows WHERE connection_id=? AND source=? AND view_state=? AND ordinal>?
    ORDER BY ordinal LIMIT ?`);
  const activeJob = db.prepare<[string, number], { id: string; state: string }>(`SELECT id, state FROM repository_sync
    WHERE connection_id=? AND generation=? AND state IN ('queued','running')`);
  const { encode: cursor, decode: position } = createCursorCodec(cursorKey);
  const followUpSyncs = new Set<string>();
  const automaticJobs = new Set<string>();
  const automaticTriggers = new Map<string, number>();

  async function serializeConnection<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = connectionLocks.get(id) ?? Promise.resolve();
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const queued = previous.catch(() => undefined).then(() => gate);
    connectionLocks.set(id, queued);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (connectionLocks.get(id) === queued) connectionLocks.delete(id);
    }
  }

  function connection(id: string, requester: Requester, cached = false) {
    const found = access.resolve(id, requester);
    if (!found) throw new ApiFailure('NOT_FOUND');
    const grant = access.readGrant(id, requester);
    if (grant === 'denied') throw new ApiFailure('ACCESS_DENIED');
    if (grant === 'unverified' && cached) throw new ApiFailure('ACCESS_UNVERIFIED');
    return { found, grant };
  }
  const current = (original: RepositoryAccess, principal: Requester) =>
    access.resolve(original.id, principal)?.generation === original.generation &&
    access.readGrant(original.id, principal) !== 'denied';

  function queueSync(requester: Requester, id: string, followUp = true) {
    const { found } = connection(id, requester);
    const job = db.transaction(() => {
      const queued = activeJob.get(id, found.generation);
      if (queued) {
        if (followUp && queued.state === 'running') followUpSyncs.add(queued.id);
        return { operationId: queued.id, created: false };
      }
      const operationId = randomUUID();
      db.prepare("INSERT INTO repository_sync VALUES (?,?,?,?,'queued',NULL,NULL,?)")
        .run(operationId, id, requester.id, found.generation, now());
      return { operationId, created: true };
    }).immediate();
    return job;
  }

  function recoverAutomatically(requester: Requester, id: string) {
    if (!automaticSync.enabled) return;
    const triggeredAt = automaticTriggers.get(id);
    if (triggeredAt !== undefined && now() - triggeredAt < automaticSync.cooldownMs) return;
    void Promise.resolve().then(() => {
      const retriggeredAt = automaticTriggers.get(id);
      if (retriggeredAt !== undefined && now() - retriggeredAt < automaticSync.cooldownMs) return;
      try {
        const queued = queueSync(requester, id, false);
        if (!queued.created) return;
        automaticTriggers.set(id, now());
        automaticJobs.add(queued.operationId);
        console.info('Automatic repository Sync queued.', {
          connectionId: id, operationId: queued.operationId, reason: automaticReason,
        });
      } catch {
        automaticTriggers.set(id, now());
        console.error('Automatic repository Sync could not be queued.', {
          connectionId: id, reason: automaticReason,
        });
      }
    });
  }

  function snapshot<Row>(requester: Requester, id: string, kind: Source, query: Paging & { state: string }): Snapshot<Row> {
    const { found } = connection(id, requester, true);
    const meta = source.get(id, kind, found.generation);
    if (!meta?.revision || meta.fetched_at === null) {
      if (query.cursor) throw new ApiFailure('SNAPSHOT_CHANGED');
      if (activeJob.get(id, found.generation)) {
        return { freshness: 'syncing', items: null, fetchedAt: null, nextCursor: null };
      }
      const freshness = meta?.failed ? 'unavailable' : 'not_synced';
      if (freshness === 'unavailable') recoverAutomatically(requester, id);
      return { freshness, items: null, fetchedAt: null, nextCursor: null };
    }
    // A successful read in another provider scope cannot renew this source's cached rows.
    if (now() - meta.fetched_at >= freshnessWindow || now() < meta.fetched_at) throw new ApiFailure('ACCESS_UNVERIFIED');
    const scope = JSON.stringify([requester.id, id, found.generation, kind, query.state]);
    const limit = pageLimit(query);
    const after = position<number>(query.cursor, scope, meta.revision, -1);
    const rows = sourceRows.all(id, kind, query.state, after, limit + 1);
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return {
      freshness: meta.failed ? 'stale' : 'current',
      items: rows.slice(0, limit).map(({ payload }) => {
        const row = JSON.parse(payload) as Row;
        return kind === 'work_items' ? {
          workflowStatus: null,
          triage: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' },
          ...(row as object),
        } as Row : row;
      }),
      fetchedAt: new Date(meta.fetched_at).toISOString(),
      nextCursor: last ? cursor(scope, meta.revision, last.ordinal) : null,
    };
  }

  function save(connection: RepositoryAccess, requester: Requester, kind: Source, rows: IssueRow[] | PullRequestRow[]) {
    db.prepare(`INSERT INTO repository_sources VALUES (?,?,?,?,?,0) ON CONFLICT(connection_id,source) DO UPDATE SET
      generation=excluded.generation,revision=excluded.revision,fetched_at=excluded.fetched_at,failed=0`)
      .run(connection.id, kind, connection.generation, randomUUID(), now());
    db.prepare('DELETE FROM repository_rows WHERE connection_id=? AND source=?').run(connection.id, kind);
    const insert = db.prepare('INSERT INTO repository_rows VALUES (?,?,?,?,?)');
    const factoryKeys = kind === 'pull_requests' ? new Set(db.prepare<[string, string], { key: string }>(
      `SELECT draft_pr_key AS key FROM tasks WHERE requester_id=? AND connection_id=? AND draft_pr_key IS NOT NULL`,
    ).all(requester.id, connection.id).map(({ key }) => key)) : new Set<string>();
    rows.forEach((row, index) => insert.run(connection.id, kind, row.state === 'merged' ? 'closed' : row.state, index,
      JSON.stringify(factoryKeys.has(row.key) ? { ...row, origin: 'factory' } : row)));
  }

  const patchIssueSnapshot = db.transaction((active: RepositoryAccess, issue: IssueRow) => {
    const meta = source.get(active.id, 'work_items', active.generation);
    if (!meta?.revision) return;
    db.prepare(`DELETE FROM repository_rows
      WHERE connection_id=? AND source='work_items' AND json_extract(payload,'$.key')=?`)
      .run(active.id, issue.key);
    const state = issue.state;
    const last = db.prepare<[string, string], { ordinal: number | null }>(`
      SELECT max(ordinal) AS ordinal FROM repository_rows
      WHERE connection_id=? AND source='work_items' AND view_state=?`).get(active.id, state);
    db.prepare('INSERT INTO repository_rows VALUES (?,?,?,?,?)')
      .run(active.id, 'work_items', state, (last?.ordinal ?? -1) + 1, JSON.stringify(issue));
    db.prepare(`UPDATE repository_sources SET revision=?
      WHERE connection_id=? AND source='work_items' AND generation=?`)
      .run(randomUUID(), active.id, active.generation);
  }).immediate;

  function failSource(original: RepositoryAccess, kind: Source): SourceResults[number] {
    const retained = source.get(original.id, kind, original.generation)?.revision;
    db.prepare(`INSERT INTO repository_sources VALUES (?,?,?,NULL,NULL,1) ON CONFLICT(connection_id,source) DO UPDATE SET
      revision=CASE WHEN generation=excluded.generation THEN revision END,
      fetched_at=CASE WHEN generation=excluded.generation THEN fetched_at END,
      generation=excluded.generation,failed=1`).run(original.id, kind, original.generation);
    return { name: kind, state: retained ? 'unchanged' : 'failed' };
  }
  function finish(job: Job, state: Job['state'], problem: string | null, sources: SourceResults | null) {
    if (followUpSyncs.delete(job.id) && problem !== 'ACCESS_DENIED' && problem !== 'ACCESS_UNVERIFIED') {
      db.prepare("UPDATE repository_sync SET state='queued',problem_code=NULL,sources=NULL,created_at=? WHERE id=? AND state='running'")
        .run(now(), job.id);
      return false;
    }
    db.prepare("UPDATE repository_sync SET state=?,problem_code=?,sources=? WHERE id=? AND state='running'")
      .run(state, problem, sources ? JSON.stringify(sources) : null, job.id);
    return true;
  }

  async function live<T>(requester: Requester, id: string, call: (client: RepositoryProvider, repo: RepositoryAccess) => Promise<T>): Promise<T> {
    const { found, grant } = connection(id, requester);
    try {
      if (grant === 'unverified') await access.verify(found, requester);
      const result = await call(await provider(found, requester), found);
      if (!current(found, requester)) throw new ApiFailure('ACCESS_UNVERIFIED');
      if (grant === 'unverified') access.recordVerification(id, requester, found.generation);
      return result;
    } catch (error) {
      if (errorCode(error) === 'ACCESS_DENIED') access.deny(id, requester, found.generation);
      if (grant === 'unverified' && errorCode(error) === 'PROVIDER_ERROR') throw new ApiFailure('ACCESS_UNVERIFIED');
      throw error;
    }
  }

  const claimJob = () => db.prepare<[], Job>(`UPDATE repository_sync SET state='running' WHERE id=(
    SELECT id FROM repository_sync WHERE state='queued' ORDER BY created_at,id LIMIT 1
  ) RETURNING *`).get();

  function assertRunnable(found: RepositoryAccess | undefined, job: Job, requester: Requester): asserts found is RepositoryAccess {
    if (!found || found.generation !== job.generation) throw new ApiFailure('ACCESS_UNVERIFIED');
    if (access.readGrant(found.id, requester) === 'denied') throw new ApiFailure('ACCESS_DENIED');
  }

  async function fetchSources(active: RepositoryAccess, requester: Requester): Promise<SettledSources> {
    await access.verify(active, requester);
    const client = await provider(active, requester);
    const observeDenial = <T>(pending: Promise<T>) => pending.catch((error: unknown) => {
      if (errorCode(error) === 'ACCESS_DENIED') access.deny(active.id, requester, active.generation);
      throw error;
    });
    return Promise.allSettled([observeDenial(client.issues()), observeDenial(client.pullRequests())]);
  }

  function storeResults(job: Job, active: RepositoryAccess, requester: Requester, [issues, pullRequests]: SettledSources) {
    const sources = [
      { kind: 'work_items', schema: ApiSchemas.issues, result: issues },
      { kind: 'pull_requests', schema: ApiSchemas.pullRequests, result: pullRequests },
    ] as const;
    return db.transaction(() => {
      const outcomes: SourceResults = [];
      let completed = 0;
      for (const { kind, schema, result } of sources) {
        if (result.status === 'fulfilled' && Value.Check(schema, {
          freshness: 'current', items: result.value, nextCursor: null, fetchedAt: new Date(now()).toISOString(),
        })) {
          save(active, requester, kind, result.value);
          completed++;
          outcomes.push({ name: kind, state: 'updated' });
        } else outcomes.push(failSource(active, kind));
      }
      outcomes.push(sessionsUnavailable);
      if (completed > 0) access.recordVerification(active.id, requester, active.generation);
      const state = completed === catalog.length ? 'completed' : completed > 0 ? 'partial' : 'failed';
      const problem = state === 'completed' ? null : 'PROVIDER_ERROR';
      return { state, terminal: finish(job, state, problem, outcomes) };
    }).immediate();
  }

  function failJob(job: Job, requester: Requester, original: RepositoryAccess | undefined, code: string) {
    return db.transaction(() => {
      let outcomes: SourceResults | null = null;
      if (original?.generation === job.generation) {
        if (code === 'ACCESS_DENIED') access.deny(original.id, requester, original.generation);
        else if (current(original, requester)) outcomes = [...catalog.map((kind) => failSource(original, kind)), sessionsUnavailable];
      }
      return { state: 'failed' as const, terminal: finish(job, 'failed', code, outcomes) };
    }).immediate();
  }

  function reportAutomaticOutcome(job: Job, state: Job['state'], problemCode: string | null, terminal: boolean) {
    if (!terminal || !automaticJobs.delete(job.id) || state === 'completed') return;
    console.error('Automatic repository Sync failed.', {
      connectionId: job.connection_id, operationId: job.id, reason: automaticReason,
      reasonCode: problemCode ?? 'PROVIDER_ERROR',
    });
  }

  return {
    automaticSyncPolicy: automaticSync,
    issues: (requester: Requester, id: string, query: ApiDto<'issueQuery'>) => snapshot<IssueRow>(requester, id, 'work_items', query),
    pullRequests: (requester: Requester, id: string, query: ApiDto<'prQuery'>) => snapshot<PullRequestRow>(requester, id, 'pull_requests', query),
    async issue(requester: Requester, id: string, key: string, query: ApiDto<'issueDetailQuery'>) {
      return live(requester, id, async (client, found) => {
        const limit = pageLimit(query);
        const scope = JSON.stringify([requester.id, id, found.generation, key, 'comments', limit]);
        const after = position<string>(query.commentCursor, scope, 'comments', '');
        const detail = await client.issue(key, limit, after || null);
        const next = detail.comments.nextCursor;
        return { ...detail, comments: { ...detail.comments, nextCursor: next === null ? null : cursor(scope, 'comments', next) } };
      });
    },
    async checks(requester: Requester, id: string, key: string, query: ApiDto<'checkQuery'>) {
      return live(requester, id, async (client, found) => {
        const result = await client.checks(key, query.headRevision);
        if (result.headRevision !== query.headRevision) throw new ApiFailure('PR_REVISION_CHANGED');
        if (!result.items) {
          if (query.cursor !== undefined) throw new ApiFailure('SNAPSHOT_CHANGED');
          return result;
        }
        const scope = JSON.stringify([requester.id, id, found.generation, key, 'checks']);
        const revision = sha256Hex(JSON.stringify(result));
        const from = position<number>(query.cursor, scope, revision, 0);
        const to = from + pageLimit(query);
        return { ...result, items: {
          items: result.items.items.slice(from, to),
          nextCursor: to < result.items.items.length ? cursor(scope, revision, to) : null,
        } } as ApiDto<'checks'>;
      });
    },
    async issueAction(requester: Requester, id: string, issueKey: string, input: ApiDto<'issueAction'>):
      Promise<ApiDto<'issueActionResult'>> {
      return serializeConnection(id, () => live(requester, id, async (client, found) => {
        const planned = planIssueAction(input.action as IssueActionId, issueKey,
          'duplicateOf' in input ? input.duplicateOf : undefined);
        if (!planned.valid) {
          throw new ApiFailure('INVALID_REQUEST', undefined, [{ field: 'duplicateOf', code: planned.error }]);
        }
        const capability = await client.issueActionCapability();
        if (!capability.available) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
        const effect = await issueEffects.perform(client, {
          connectionId: found.id, connectionGeneration: found.generation, requestId: input.requestId,
          issueKey, expectedRevision: input.expectedRevision, plan: planned.plan,
        }, { capabilityChecked: true });
        if (effect.state !== 'confirmed') {
          if (effect.problemCode === 'RATE_LIMITED') {
            throw new ApiFailure('RATE_LIMITED', (effect as typeof effect & { retryAfter?: number }).retryAfter);
          }
          if (effect.problemCode === 'ACCESS_DENIED' || effect.problemCode === 'AUTH_REQUIRED' ||
            effect.problemCode === 'NOT_FOUND' || effect.problemCode === 'INVALID_REQUEST' ||
            effect.problemCode === 'ISSUE_CHANGED') {
            throw new ApiFailure(effect.problemCode);
          }
          throw new ApiFailure('PROVIDER_ERROR');
        }
        const remembered = (effect as typeof effect & { issue?: IssueRow }).issue;
        const issue: IssueRow = {
          ...(remembered ?? (await client.issue(issueKey, 1, null)).issue),
          triage: capability,
        };
        patchIssueSnapshot(found, issue);
        return { issue };
      }));
    },
    sync(requester: Requester, id: string) {
      return { operationId: queueSync(requester, id).operationId };
    },
    read(requester: Requester, id: string): OperationView {
      const job = byJob.get(id);
      if (!job || job.user_id !== requester.id) throw new ApiFailure('NOT_FOUND');
      const { found } = connection(job.connection_id, requester);
      if (found.generation !== job.generation) throw new ApiFailure('NOT_FOUND');
      return { id, kind: 'sync_connection', state: job.state, problemCode: job.problem_code,
        ...(job.sources && { sources: JSON.parse(job.sources) as SourceResults }) };
    },
    recoverInterrupted() {
      db.transaction(() => {
        db.prepare("UPDATE repository_sync SET state='queued' WHERE state='running'").run();
        issueEffects.recoverInterrupted();
      }).immediate();
    },
    async runNextOperation(signal?: AbortSignal): Promise<boolean> {
      if (signal?.aborted) return false;
      const job = claimJob();
      if (!job) return false;
      await serializeConnection(job.connection_id, async () => {
        if (signal?.aborted) return;
        const requester = { id: job.user_id };
        let original: RepositoryAccess | undefined;
        try {
          original = access.resolve(job.connection_id, requester);
          assertRunnable(original, job, requester);
          const results = await fetchSources(original, requester);
          if (signal?.aborted) return;
          if (results.some((item) => item.status === 'rejected' && errorCode(item.reason) === 'ACCESS_DENIED')) {
            throw new ApiFailure('ACCESS_DENIED');
          }
          if (!current(original, requester)) throw new ApiFailure('ACCESS_UNVERIFIED');
          const outcome = storeResults(job, original, requester, results);
          reportAutomaticOutcome(job, outcome.state, outcome.state === 'completed' ? null : 'PROVIDER_ERROR', outcome.terminal);
        } catch (error) {
          if (signal?.aborted) return;
          const code = errorCode(error);
          const outcome = failJob(job, requester, original, code);
          reportAutomaticOutcome(job, outcome.state, code, outcome.terminal);
        }
      });
      return true;
    },
  };
}
