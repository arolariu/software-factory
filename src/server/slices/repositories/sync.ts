import { createHash, randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import Value from 'typebox/value';
import { IssuesSnapshotResponse } from '../../../shared/slices/issues/schemas.js';
import type {
  IssueDetailDto,
  IssueDetailQueryDto,
  IssueQueryDto,
  IssueRowDto,
  IssuesSnapshotDto,
  IssueUpdatedDto,
  UpdateIssueDto,
} from '../../../shared/slices/issues/schemas.js';
import type {
  OperationAcceptedDto, OperationDto, SnapshotRefreshRequestDto, SnapshotRefreshResponseDto,
} from '../../../shared/slices/repositories/schemas.js';
import type { Requester } from '../../../shared/core/types.js';
import { PullRequestsResponse, type PullRequestRowDto, type PullRequestsQueryDto, type PullRequestsResponseDto } from '../../../shared/slices/pull-requests/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { domainOperation, markActiveDomainFailure } from '../../core/telemetry/domain.js';
import { recordSafeFailure } from '../../core/telemetry/errors.js';
import { logEvent } from '../../core/telemetry/logger.js';
import {
  AUTOMATIC_SYNC_REASON,
  DEFAULT_AUTO_SYNC_COOLDOWN_MS,
  DEFAULT_SNAPSHOT_PAGE_LIMIT,
  REPOSITORY_SYNC_CATALOG,
  SESSIONS_UNAVAILABLE_SOURCE,
  SNAPSHOT_FRESHNESS_WINDOW_MS,
  SNAPSHOT_REFRESH_AFTER_MS,
} from './constants.js';
import { createCursorCodec } from './cursors.js';
import { createSnapshotStore } from './snapshot-store.js';
import type {
  ArtifactBranchSyncHooks,
  FactoryWorkItems,
  IssueChanges,
  IssueEdit,
  IssueUpdatesPort,
  BoundRepositoryAccess as RepositoryAccess,
  RepositoryAccessPorts,
  RepositoryAutoSyncPolicy,
  RepositoryProvider,
  SnapshotSource,
} from './types.js';

export type { RepositoryAutoSyncPolicy };

/** Configuration dependencies for {@link createRepositoryService}. */
export interface RepositoryServiceOptions {
  db: SQLite.Database;
  cursorKey: Uint8Array;
  access: RepositoryAccessPorts;
  provider(
    connection: RepositoryAccess,
    requester: Requester,
  ): RepositoryProvider | Promise<RepositoryProvider>;
  now?: (() => number) | undefined;
  automaticSync?: RepositoryAutoSyncPolicy | undefined;
  artifactBranchHooks?: ArtifactBranchSyncHooks | undefined;
  readLocalSnapshot?: ((id: string, requester: Requester) => Promise<SettledSources>) | undefined;
  inspectLocal?: ((id: string, requester: Requester) => Promise<string>) | undefined;
  metadata?: FactoryWorkItems | undefined;
  issueUpdates?: IssueUpdatesPort | undefined;
}

type SourceResults = NonNullable<OperationDto['sources']>;
type Snapshot<Row> =
  | {
      freshness: 'unavailable' | 'not_synced' | 'syncing';
      items: null;
      fetchedAt: null;
      nextCursor: null;
    }
  | {
      freshness: 'current' | 'stale';
      items: Row[];
      fetchedAt: string;
      expiresInMs: number;
      nextCursor: string | null;
    };
type Paging = { cursor?: string; limit?: string };
type Job = {
  id: string;
  connection_id: string;
  user_id: string;
  generation: number;
  state: OperationDto['state'];
  problem_code: string | null;
  provision_artifact_branch: number;
  snapshot_only: number;
};
type SettledSources = [PromiseSettledResult<IssueRowDto[]>, PromiseSettledResult<PullRequestRowDto[]>];

/** Default automatic repository Sync recovery policy (`enabled: true`, `cooldownMs: 60_000`). */
export const defaultRepositoryAutoSyncPolicy: Readonly<RepositoryAutoSyncPolicy> = {
  enabled: true,
  cooldownMs: DEFAULT_AUTO_SYNC_COOLDOWN_MS,
};

const errorCode = (error: unknown) =>
  error instanceof ApiFailure ? error.code : 'PROVIDER_ERROR';
const pageLimit = (input: { limit?: string }) =>
  Number(input.limit ?? DEFAULT_SNAPSHOT_PAGE_LIMIT);

const refusedUpdateCodes = new Set<ApiFailure['code']>([
  'ACCESS_DENIED',
  'ACCESS_UNVERIFIED',
  'AUTH_REQUIRED',
  'CAPABILITY_UNAVAILABLE',
  'INVALID_REQUEST',
  'ISSUE_CHANGED',
  'NOT_FOUND',
  'RATE_LIMITED',
  'REQUEST_ID_REUSED',
]);

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, canonical(item)]),
  );
}

const issueUpdateFingerprint = (input: unknown): string =>
  createHash('sha256').update(JSON.stringify(canonical(input))).digest('hex');

function failedIssueUpdate(code: ApiFailure['code']) {
  const failure = new ApiFailure(code);
  failure.effectState = 'failed';
  return failure;
}

function sameValues(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    new Set(left).size === left.length &&
    left.every((value) => right.includes(value))
  );
}

/**
 * Validates `changes` against `edit` capability metadata and `expectedRevision`,
 * rejecting stale revisions, unknown options, duplicate selections, and no-op patches.
 */
export function validateIssueChanges(
  edit: IssueEdit,
  expectedRevision: string,
  changes: IssueChanges,
): IssueChanges {
  if (!edit.available) {
    throw new ApiFailure('CAPABILITY_UNAVAILABLE', undefined, [
      { field: 'issue', code: edit.reasonCode },
    ]);
  }
  if (edit.revision !== expectedRevision) throw new ApiFailure('ISSUE_CHANGED');
  if (Object.keys(changes).length === 0) {
    throw new ApiFailure('INVALID_REQUEST', undefined, [{ field: 'changes', code: 'NO_CHANGES' }]);
  }
  const patch: IssueChanges = {};
  const fieldFailure = (field: string, code: string): never => {
    throw new ApiFailure('INVALID_REQUEST', undefined, [{ field, code }]);
  };
  for (const [key, requested] of Object.entries(changes)) {
    const name = key === 'body' ? 'description' : key;
    const field = edit.fields.find((candidate) => candidate.name === name);
    if (!field) return fieldFailure(key, 'FIELD_UNAVAILABLE');
    switch (field.name) {
      case 'title':
        if (typeof requested !== 'string') return fieldFailure(key, 'INVALID_VALUE');
        if (!requested.trim()) return fieldFailure(key, 'REQUIRED');
        if (requested.trim() === field.value) return fieldFailure(key, 'NO_CHANGES');
        patch.title = requested.trim();
        break;
      case 'description':
        if (typeof requested !== 'string') return fieldFailure(key, 'INVALID_VALUE');
        if (requested === field.value.content) return fieldFailure(key, 'NO_CHANGES');
        patch.body = requested;
        break;
      case 'labels':
        if (!Array.isArray(requested) || requested.some((item) => typeof item !== 'string')) {
          return fieldFailure(key, 'INVALID_VALUE');
        }
        if (
          new Set(requested).size !== requested.length ||
          requested.some((item) => !field.options.includes(item))
        ) {
          return fieldFailure(key, 'UNKNOWN_OPTION');
        }
        if (sameValues(requested, field.value)) return fieldFailure(key, 'NO_CHANGES');
        patch.labels = [...requested];
        break;
      case 'assignees': {
        if (!Array.isArray(requested) || requested.some((item) => typeof item !== 'string')) {
          return fieldFailure(key, 'INVALID_VALUE');
        }
        const ids = field.options.map(({ id }) => id);
        if (
          new Set(requested).size !== requested.length ||
          requested.some((item) => !ids.includes(item))
        ) {
          return fieldFailure(key, 'UNKNOWN_OPTION');
        }
        if (sameValues(requested, field.value.map(({ id }) => id))) {
          return fieldFailure(key, 'NO_CHANGES');
        }
        patch.assignees = [...requested];
        break;
      }
    }
  }
  return patch;
}

/** Parses `FACTORY_REPOSITORY_AUTO_SYNC` and `FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS` from `env`. */
export function parseRepositoryAutoSyncPolicy(
  env: Partial<
    Pick<
      NodeJS.ProcessEnv,
      'FACTORY_REPOSITORY_AUTO_SYNC' | 'FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS'
    >
  >,
): RepositoryAutoSyncPolicy {
  const configured = env.FACTORY_REPOSITORY_AUTO_SYNC;
  let enabled = defaultRepositoryAutoSyncPolicy.enabled;
  if (configured !== undefined) {
    if (configured === '1' || configured === 'true') enabled = true;
    else if (configured === '0' || configured === 'false') enabled = false;
    else throw new Error('FACTORY_REPOSITORY_AUTO_SYNC must be 1, true, 0, or false.');
  }
  const cooldownValue = env.FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS;
  const cooldownMs =
    cooldownValue === undefined
      ? defaultRepositoryAutoSyncPolicy.cooldownMs
      : Number(cooldownValue);
  if (
    (!/^[0-9]+$/.test(cooldownValue ?? '') && cooldownValue !== undefined) ||
    !Number.isSafeInteger(cooldownMs) ||
    cooldownMs <= 0
  ) {
    throw new Error('FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS must be a positive integer.');
  }
  return { enabled, cooldownMs };
}

/** Public domain service surface returned by {@link createRepositoryService}. */
export interface RepositoryService {
  refreshSnapshot(requester: Requester, id: string, input: SnapshotRefreshRequestDto): SnapshotRefreshResponseDto;
  inspectAccess(connection: RepositoryAccess, requester: Requester): Promise<void>;
  readonly automaticSyncPolicy: RepositoryAutoSyncPolicy;
  issues(requester: Requester, id: string, query: IssueQueryDto): IssuesSnapshotDto;
  pullRequests(requester: Requester, id: string, query: PullRequestsQueryDto): PullRequestsResponseDto;
  issue(
    requester: Requester,
    id: string,
    key: string,
    query: IssueDetailQueryDto,
  ): Promise<IssueDetailDto>;
  updateIssue(
    requester: Requester,
    id: string,
    key: string,
    input: UpdateIssueDto & { changes: IssueChanges },
  ): Promise<IssueUpdatedDto>;
  sync(
    requester: Requester,
    id: string,
    options?: { provisionArtifactBranch?: boolean },
  ): OperationAcceptedDto;
  read(requester: Requester, id: string): OperationDto;
  recoverInterrupted(): void;
  runNextOperation(signal?: AbortSignal): Promise<boolean>;
}

/**
 * Creates the SQLite-backed repository snapshot reader, live issue reader/editor, and durable
 * Sync worker owning `repository_sources`, `repository_rows`, and `repository_sync`.
 */
export function createRepositoryService({
  db,
  cursorKey,
  access,
  provider,
  now = Date.now,
  automaticSync = defaultRepositoryAutoSyncPolicy,
  artifactBranchHooks,
  readLocalSnapshot,
  inspectLocal,
  metadata,
  issueUpdates,
}: RepositoryServiceOptions): RepositoryService {
  const byJob = db.prepare<[string], Job>('SELECT * FROM repository_sync WHERE id=?');
  const hasArtifactBranch = db.prepare<[string, string], { found: number }>(
    'SELECT 1 AS found FROM artifact_branches WHERE connection_id=? AND user_id=?',
  );
  const snapshots = createSnapshotStore(db, now);
  const activeJob = db.prepare<[string, number], { id: string; state: string }>(
    `SELECT id, state FROM repository_sync
    WHERE connection_id=? AND generation=? AND state IN ('queued','running')`,
  );
  const { encode: cursor, decode: position } = createCursorCodec(cursorKey);
  const followUpSyncs = new Set<string>();
  const automaticJobs = new Set<string>();
  const nextAttempt = new Map<string, number>();

  function backOff(job: Job, error: unknown) {
    const delay = error instanceof ApiFailure && error.retryAfter ? error.retryAfter * 1000 : 0;
    if (!job.snapshot_only && !delay) return;
    const key = `${job.connection_id}:${job.generation}`;
    nextAttempt.set(key, Math.max(nextAttempt.get(key) ?? 0, now() + Math.max(automaticSync.cooldownMs, delay)));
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

  const promote = db.prepare(`UPDATE repository_sync SET snapshot_only=0,
    provision_artifact_branch=max(provision_artifact_branch,?) WHERE id=?`);
  const insertSync = db.prepare(`INSERT INTO repository_sync
    (id,connection_id,user_id,generation,state,problem_code,created_at,provision_artifact_branch,snapshot_only)
    VALUES (?,?,?,?,'queued',NULL,?,?,?)`);
  const requeueSync = db.prepare(
    "UPDATE repository_sync SET state='queued',problem_code=NULL,created_at=? WHERE id=? AND state='running'",
  );
  const finishSync = db.prepare(
    "UPDATE repository_sync SET state=?,problem_code=? WHERE id=? AND state='running'",
  );
  const resultsOf = db.prepare<[string], SourceResults[number]>(
    'SELECT name,state FROM repository_sync_sources WHERE sync_id=? ORDER BY ordinal',
  );
  const deleteResults = db.prepare('DELETE FROM repository_sync_sources WHERE sync_id=?');
  const insertResult = db.prepare('INSERT INTO repository_sync_sources (sync_id,ordinal,name,state) VALUES (?,?,?,?)');
  const claimNextSync = db.prepare<[], Job>(`UPDATE repository_sync SET state='running' WHERE id=(
      SELECT id FROM repository_sync WHERE state='queued' ORDER BY created_at,id LIMIT 1
    ) RETURNING *`);
  const requeueInterrupted = db.prepare("UPDATE repository_sync SET state='queued' WHERE state='running'");

  function queueSync(
    requester: Requester,
    id: string,
    options: { followUp?: boolean; provisionArtifactBranch?: boolean; snapshotOnly?: boolean } = {},
  ) {
    const followUp = options.followUp ?? true;
    const provision = options.provisionArtifactBranch === true ? 1 : 0;
    const { found } = connection(id, requester);
    return db
      .transaction(() => {
        const queued = activeJob.get(id, found.generation);
        if (queued) {
          if (!options.snapshotOnly && followUp) {
            if (queued.state === 'running') followUpSyncs.add(queued.id);
            promote.run(provision, queued.id);
          }
          return { operationId: queued.id, created: false };
        }
        const operationId = randomUUID();
        insertSync.run(operationId, id, requester.id, found.generation, now(), provision, options.snapshotOnly ? 1 : 0);
        return { operationId, created: true };
      })
      .immediate();
  }

  const admit = db.transaction((requester: Requester, id: string, input: SnapshotRefreshRequestDto): SnapshotRefreshResponseDto => {
    const { found } = connection(id, requester, true);
    if (found.generation !== input.generation) throw new ApiFailure('ACCESS_UNVERIFIED');
    if (!automaticSync.enabled || (found.provider !== 'local_git' &&
      (found.provider !== 'github' || found.target.host !== 'github.com'))) {
      return { state: 'disabled', checkAfterMs: null };
    }
    const running = activeJob.get(id, found.generation);
    if (running) return { state: 'joined', operationId: running.id };
    const fetched = snapshots.meta(id, input.source, found.generation)?.fetched_at;
    if (fetched == null) return { state: 'not_synced', checkAfterMs: null };
    const at = now();
    const age = at - fetched;
    if (age < 0) throw new ApiFailure('ACCESS_UNVERIFIED');
    if (age < SNAPSHOT_REFRESH_AFTER_MS) {
      return { state: 'current', fetchedAt: new Date(fetched).toISOString(), checkAfterMs: SNAPSHOT_REFRESH_AFTER_MS - age };
    }
    const key = `${id}:${found.generation}`;
    const wait = (nextAttempt.get(key) ?? 0) - at;
    if (wait > 0) return { state: 'deferred', checkAfterMs: wait };
    const { operationId } = queueSync(requester, id, { snapshotOnly: true });
    nextAttempt.set(key, at + automaticSync.cooldownMs);
    automaticJobs.add(operationId);
    return { state: 'queued', operationId };
  });

  function recoverAutomatically(requester: Requester, id: string, generation: number) {
    if (!automaticSync.enabled) return;
    const key = `${id}:${generation}`;
    if ((nextAttempt.get(key) ?? 0) > now()) return;
    void Promise.resolve().then(() => {
      if ((nextAttempt.get(key) ?? 0) > now()) return;
      try {
        const { found } = connection(id, requester, true);
        if (found.generation !== generation) return;
        const queued = queueSync(requester, id, {
          followUp: false,
          snapshotOnly: found.grantId === null,
          provisionArtifactBranch: false,
        });
        if (!queued.created) return;
        nextAttempt.set(key, now() + automaticSync.cooldownMs);
        automaticJobs.add(queued.operationId);
        logEvent('info', 'AUTOMATIC_REPOSITORY_SYNC_QUEUED', {
          'connection.id': id,
          'operation.id': queued.operationId,
          'reason.code': AUTOMATIC_SYNC_REASON,
          reasonCode: AUTOMATIC_SYNC_REASON,
        });
      } catch {
        nextAttempt.set(key, now() + automaticSync.cooldownMs);
        recordSafeFailure('AUTOMATIC_REPOSITORY_SYNC_QUEUE_FAILED', 'error', {
          'connection.id': id,
        });
      }
    });
  }

  function snapshot<Row>(
    requester: Requester,
    id: string,
    kind: SnapshotSource,
    query: Paging & { state: string },
  ): Snapshot<Row> {
    const { found } = connection(id, requester, true);
    const meta = snapshots.meta(id, kind, found.generation);
    if (!meta?.revision || meta.fetched_at === null) {
      if (query.cursor) throw new ApiFailure('SNAPSHOT_CHANGED');
      if (activeJob.get(id, found.generation)) {
        return { freshness: 'syncing', items: null, fetchedAt: null, nextCursor: null };
      }
      const freshness = meta?.failed ? 'unavailable' : 'not_synced';
      if (freshness === 'unavailable') recoverAutomatically(requester, id, found.generation);
      return { freshness, items: null, fetchedAt: null, nextCursor: null };
    }
    const age = now() - meta.fetched_at;
    if (age >= SNAPSHOT_FRESHNESS_WINDOW_MS || age < 0) {
      throw new ApiFailure('ACCESS_UNVERIFIED');
    }
    const scope = JSON.stringify([requester.id, id, found.generation, kind, query.state]);
    const limit = pageLimit(query);
    const after = position<number>(query.cursor, scope, meta.revision, -1);
    const rows = snapshots.page(id, kind, query.state, after, limit + 1);
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    const factoryWorkItems =
      kind === 'work_items' && metadata
        ? metadata.listWorkItemKeysCreatedInFactory(id)
        : null;
    return {
      freshness: meta.failed ? 'stale' : 'current',
      items: rows.slice(0, limit).map((row) => {
        const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
        if (kind === 'pull_requests') delete payload['checks'];
        if (
          factoryWorkItems &&
          typeof payload['key'] === 'string' &&
          factoryWorkItems.has(payload['key'])
        ) {
          payload['createdInFactory'] = true;
        }
        return payload as Row;
      }),
      fetchedAt: new Date(meta.fetched_at).toISOString(),
      expiresInMs: SNAPSHOT_FRESHNESS_WINDOW_MS - age,
      nextCursor: last ? cursor(scope, meta.revision, last.ordinal) : null,
    };
  }

  function failSource(original: RepositoryAccess, kind: SnapshotSource): SourceResults[number] {
    return { name: kind, state: snapshots.fail(original, kind) };
  }

  const finishWithResults = db.transaction((id: string, state: Job['state'], problem: string | null, results: SourceResults) => {
    if (!finishSync.run(state, problem, id).changes) return;
    deleteResults.run(id);
    results.forEach((result, index) => insertResult.run(id, index + 1, result.name, result.state));
  });

  function finish(
    job: Job,
    state: Job['state'],
    problem: string | null,
    sources: SourceResults | null,
  ) {
    if (
      (followUpSyncs.delete(job.id) || (job.snapshot_only === 1 && byJob.get(job.id)?.snapshot_only === 0)) &&
      problem !== 'ACCESS_DENIED' &&
      problem !== 'ACCESS_UNVERIFIED'
    ) {
      requeueSync.run(now(), job.id);
      return false;
    }
    finishWithResults.immediate(job.id, state, problem, sources ?? []);
    return true;
  }

  async function live<T>(
    requester: Requester,
    id: string,
    call: (client: RepositoryProvider, repo: RepositoryAccess) => Promise<T>,
    effectConfirmed: () => boolean = () => false,
  ): Promise<T> {
    const { found, grant } = connection(id, requester);
    try {
      if (grant === 'unverified') await access.verify(found, requester);
      const result = await call(await provider(found, requester), found);
      if (!effectConfirmed() && !current(found, requester)) {
        throw new ApiFailure('ACCESS_UNVERIFIED');
      }
      if (grant === 'unverified') access.recordVerification(id, requester, found.generation);
      return result;
    } catch (error) {
      if (errorCode(error) === 'ACCESS_DENIED') access.deny(id, requester, found.generation);
      if (grant === 'unverified' && errorCode(error) === 'PROVIDER_ERROR') {
        throw new ApiFailure('ACCESS_UNVERIFIED');
      }
      throw error;
    }
  }

  const claimJob = () => claimNextSync.get();

  function assertRunnable(
    found: RepositoryAccess | undefined,
    job: Job,
    requester: Requester,
  ): asserts found is RepositoryAccess {
    if (!found || found.generation !== job.generation) throw new ApiFailure('ACCESS_UNVERIFIED');
    if (access.readGrant(found.id, requester) === 'denied') throw new ApiFailure('ACCESS_DENIED');
  }

  async function fetchSources(
    active: RepositoryAccess,
    requester: Requester,
    passive: boolean,
  ): Promise<SettledSources> {
    if (passive && active.grantId === null) {
      if (!readLocalSnapshot) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return readLocalSnapshot(active.id, requester);
    }
    await access.verify(active, requester);
    if (active.grantId === null) await artifactBranchHooks?.inspect(requester, active.id);
    const client = await provider(active, requester);
    const observeDenial = <T>(pending: Promise<T>) =>
      pending.catch((error: unknown) => {
        if (errorCode(error) === 'ACCESS_DENIED') {
          access.deny(active.id, requester, active.generation);
        }
        throw error;
      });
    return Promise.allSettled([observeDenial(client.issues()), observeDenial(client.pullRequests())]);
  }

  function storeResults(
    job: Job,
    active: RepositoryAccess,
    requester: Requester,
    [issues, pullRequests]: SettledSources,
  ) {
    const sources = [
      { kind: 'work_items', schema: IssuesSnapshotResponse, result: issues },
      { kind: 'pull_requests', schema: PullRequestsResponse, result: pullRequests },
    ] as const;
    return db
      .transaction(() => {
        const outcomes: SourceResults = [];
        let completed = 0;
        for (const { kind, schema, result } of sources) {
          if (
            result.status === 'fulfilled' &&
            Value.Check(schema, {
              freshness: 'current',
              items: result.value,
              nextCursor: null,
              fetchedAt: new Date(now()).toISOString(),
            })
          ) {
            snapshots.save(active, kind, result.value);
            completed++;
            outcomes.push({ name: kind, state: 'updated' });
          } else {
            backOff(job, result.status === 'rejected' ? result.reason : undefined);
            outcomes.push(failSource(active, kind));
          }
        }
        outcomes.push(SESSIONS_UNAVAILABLE_SOURCE);
        if (completed > 0) access.recordVerification(active.id, requester, active.generation);
        const state: Job['state'] =
          completed === REPOSITORY_SYNC_CATALOG.length
            ? 'completed'
            : completed > 0
              ? 'partial'
              : 'failed';
        const problem = state === 'completed' ? null : 'PROVIDER_ERROR';
        return { state, problem, terminal: finish(job, state, problem, outcomes) };
      })
      .immediate();
  }

  function failJob(
    job: Job,
    requester: Requester,
    original: RepositoryAccess | undefined,
    code: string,
  ) {
    return db
      .transaction(() => {
        let outcomes: SourceResults | null = null;
        if (original?.generation === job.generation) {
          if (code === 'ACCESS_DENIED') access.deny(original.id, requester, original.generation);
          else if (!snapshots.invalidateLocal(original, code) && current(original, requester)) {
            outcomes = [
              ...REPOSITORY_SYNC_CATALOG.map((kind) => failSource(original, kind)),
              SESSIONS_UNAVAILABLE_SOURCE,
            ];
          }
        }
        return { state: 'failed' as const, terminal: finish(job, 'failed', code, outcomes) };
      })
      .immediate();
  }

  function reportAutomaticOutcome(
    job: Job,
    state: Job['state'],
    terminal: boolean,
    code?: string,
  ) {
    if (!terminal || !automaticJobs.delete(job.id) || state === 'completed') return;
    recordSafeFailure('AUTOMATIC_REPOSITORY_SYNC_FAILED', 'error', {
      'connection.id': job.connection_id,
      'operation.id': job.id,
      ...(code ? { 'reason.code': code } : {}),
    });
  }

  return {
    automaticSyncPolicy: automaticSync,
    refreshSnapshot: admit.immediate,
    async inspectAccess(connection, requester) {
      if (connection.grantId !== null) return access.verify(connection, requester);
      if (!inspectLocal) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      try {
        await inspectLocal(connection.id, requester);
      } catch (error) {
        snapshots.invalidateLocal(connection, errorCode(error));
        throw error;
      }
    },
    issues: (requester: Requester, id: string, query: IssueQueryDto) =>
      snapshot<IssueRowDto>(requester, id, 'work_items', query),
    pullRequests: (requester: Requester, id: string, query: PullRequestsQueryDto) =>
      snapshot<PullRequestRowDto>(requester, id, 'pull_requests', query),
    async issue(requester: Requester, id: string, key: string, query: IssueDetailQueryDto) {
      return live(requester, id, async (client, found) => {
        const limit = pageLimit(query);
        const scope = JSON.stringify([requester.id, id, found.generation, key, 'comments', limit]);
        const after = position<string>(query.commentCursor, scope, 'comments', '');
        const detail = await client.issue(key, limit, after || null);
        const next = detail.comments.nextCursor;
        const createdInFactory = metadata?.getWorkItem(id, key)?.createdInFactory === true;
        return {
          ...detail,
          issue: createdInFactory ? { ...detail.issue, createdInFactory: true } : detail.issue,
          comments: {
            ...detail.comments,
            nextCursor: next === null ? null : cursor(scope, 'comments', next),
          },
        };
      });
    },
    async updateIssue(
      requester: Requester,
      id: string,
      key: string,
      input: UpdateIssueDto & { changes: IssueChanges },
    ): Promise<IssueUpdatedDto> {
      if (!issueUpdates) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      const { found } = connection(id, requester);
      if (input.changes.state && found.provider !== 'github') throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      const fingerprint = issueUpdateFingerprint({
        connectionId: id,
        workItemKey: key,
        ...(input.changes.state && { generation: found.generation, repositoryId: found.repositoryId }),
        input,
      });
      let confirmed = false;
      return live(
        requester,
        id,
        async (client) => {
          if (
            !client.editWorkItem ||
            !client.normalizeWorkItemChanges ||
            !client.updateWorkItem ||
            !client.findUpdatedWorkItem
          ) {
            throw new ApiFailure('CAPABILITY_UNAVAILABLE');
          }
          const existing = issueUpdates.existing(requester, input.requestId, fingerprint);
          if (existing) {
            if (existing.result.state === 'confirmed') {
              confirmed = true;
              return existing.result.result;
            }
            if (existing.result.state === 'failed') throw failedIssueUpdate(existing.result.code);
            if (existing.result.state === 'pending') throw new ApiFailure('ISSUE_UPDATE_PENDING');
            if (existing.result.state === 'uncertain') {
              const verified = await client.findUpdatedWorkItem(key, input.changes);
              if (!verified) throw new ApiFailure('ISSUE_UPDATE_UNCERTAIN');
              const result = { issue: verified };
              issueUpdates.confirm(
                existing.id,
                `${id}:${key}:${verified.revision ?? 'updated'}`,
                result,
              );
              confirmed = true;
              try {
                queueSync(requester, id);
              } catch {
                /* The reconciled update is already confirmed. */
              }
              return result;
            }
          }
          const patch = input.changes.state ? { state: input.changes.state } : validateIssueChanges(
            await client.editWorkItem(key),
            input.expectedRevision,
            client.normalizeWorkItemChanges(input.changes),
          );
          const started = issueUpdates.begin(requester, {
            connectionId: id,
            connectionGeneration: found.generation,
            workItemKey: key,
            requestId: input.requestId,
            fingerprint,
          });
          if (started.state === 'confirmed') {
            confirmed = true;
            return started.result;
          }
          if (started.state === 'failed') throw failedIssueUpdate(started.code);
          if (started.state === 'pending') throw new ApiFailure('ISSUE_UPDATE_PENDING');
          if (started.state === 'uncertain') {
            const verified = await client.findUpdatedWorkItem(key, input.changes);
            if (!verified) throw new ApiFailure('ISSUE_UPDATE_UNCERTAIN');
            const result = { issue: verified };
            issueUpdates.confirm(
              issueUpdates.existing(requester, input.requestId, fingerprint)!.id,
              `${id}:${key}:${verified.revision ?? 'updated'}`,
              result,
            );
            confirmed = true;
            try {
              queueSync(requester, id);
            } catch {
              /* The reconciled update is already confirmed. */
            }
            return result;
          }
          try {
            const issue = await client.updateWorkItem(key, input.expectedRevision, patch);
            const result = { issue };
            issueUpdates.confirm(started.id, `${id}:${key}:${issue.revision ?? 'updated'}`, result);
            confirmed = true;
            try {
              queueSync(requester, id);
            } catch {
              /* The authoritative update is already confirmed. */
            }
            return result;
          } catch (error) {
            const code = errorCode(error) as ApiFailure['code'];
            if (refusedUpdateCodes.has(code)) issueUpdates.fail(started.id, code);
            else issueUpdates.uncertain(started.id, code);
            throw error instanceof ApiFailure ? error : new ApiFailure(code);
          }
        },
        () => confirmed,
      );
    },
    sync(requester: Requester, id: string, options?: { provisionArtifactBranch?: boolean }) {
      const provisionArtifactBranch = options?.provisionArtifactBranch ?? true;
      const queued = queueSync(requester, id, { followUp: true, provisionArtifactBranch });
      if (provisionArtifactBranch) automaticJobs.delete(queued.operationId);
      return { operationId: queued.operationId };
    },
    read(requester: Requester, id: string): OperationDto {
      const job = byJob.get(id);
      if (!job || job.user_id !== requester.id) throw new ApiFailure('NOT_FOUND');
      const { found } = connection(job.connection_id, requester);
      if (found.generation !== job.generation) throw new ApiFailure('NOT_FOUND');
      const sources = resultsOf.all(id);
      return {
        id,
        kind: 'sync_connection',
        state: job.state,
        problemCode: job.problem_code,
        ...(sources.length > 0 && { sources }),
      };
    },
    recoverInterrupted() {
      requeueInterrupted.run();
      issueUpdates?.recoverInterrupted();
    },
    async runNextOperation(signal?: AbortSignal): Promise<boolean> {
      if (signal?.aborted) return false;
      const job = claimJob();
      if (!job) return false;
      const requester = { id: job.user_id };
      return domainOperation(
        'repo.sync',
        { 'connection.id': job.connection_id, 'operation.id': job.id },
        async () => {
          let original: RepositoryAccess | undefined;
          try {
            original = access.resolve(job.connection_id, requester);
            assertRunnable(original, job, requester);
            const results = await fetchSources(original, requester, job.snapshot_only === 1);
            if (signal?.aborted) return true;
            if (
              results.some(
                (item) => item.status === 'rejected' && errorCode(item.reason) === 'ACCESS_DENIED',
              )
            ) {
              throw new ApiFailure('ACCESS_DENIED');
            }
            const latest = access.resolve(original.id, requester);
            if (!current(original, requester) || latest?.grantId !== original.grantId ||
              latest.repositoryId !== original.repositoryId) throw new ApiFailure('ACCESS_UNVERIFIED');
            const outcome = storeResults(job, original, requester, results);
            if (outcome.state === 'failed') {
              markActiveDomainFailure();
            }
            if (!job.snapshot_only && original.grantId !== null && artifactBranchHooks && outcome.state !== 'failed' && !signal?.aborted) {
              const hasRow = artifactBranchHooks.hasBranch
                ? artifactBranchHooks.hasBranch(requester, job.connection_id)
                : hasArtifactBranch.get(job.connection_id, requester.id) !== undefined;
              try {
                if (hasRow) {
                  await artifactBranchHooks.inspect(requester, job.connection_id);
                } else if (job.provision_artifact_branch === 1) {
                  await artifactBranchHooks.ensure(requester, job.connection_id);
                }
              } catch {
                // Artifact branch checks are non-fatal to issue/PR sync snapshots.
              }
            }
            reportAutomaticOutcome(
              job,
              outcome.state,
              outcome.terminal,
              outcome.problem ?? undefined,
            );
          } catch (error) {
            if (signal?.aborted) return true;
            const code = errorCode(error);
            backOff(job, error);
            const outcome = failJob(job, requester, original, code);
            markActiveDomainFailure();
            reportAutomaticOutcome(job, outcome.state, outcome.terminal, code);
          }
          return true;
        },
      );
    },
  };
}
