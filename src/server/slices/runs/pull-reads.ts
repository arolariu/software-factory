import { createHmac, timingSafeEqual } from 'node:crypto';
import type { RunPullDto, RunPullFileDto, RunPullFileQueryDto } from '../../../shared/slices/runs/schemas.js';
import type { Requester } from '../../../shared/core/types.js';
import { ApiFailure } from '../../core/http/problems.js';
import type { AccessIdentity, RunAccessService } from './access.js';
import {
  LIVE_PULL_CACHE_TTL_MS,
  MAX_LIVE_DOC_CHARS,
  MAX_LIVE_PULL_FILES,
  MAX_PULL_CACHE_ENTRIES,
  RUN_PULL_FILE_PROOF_PREFIX,
} from './constants.js';
import { baseSnapshotFor, fileIdFor } from './pull-file.js';
import { documentPaths } from './runtimes/github-managed/documents.js';
import type { RunStore } from './store/store.js';
import { RunAccessLost, type AccessLostCode, type RunRecord } from './types.js';

const clipDoc = (text: string | null) => (text === null ? null : text.slice(0, MAX_LIVE_DOC_CHARS));

type CachedFiles = { files: { path: string; previousPath: string | null }[]; complete: boolean };
type CachedDocs = { plan: string | null; adr: string | null; planTruncated: boolean; adrTruncated: boolean };

const PULL_ACCESS_PROBLEM: Readonly<Record<AccessLostCode, ApiFailure['code']>> = {
  REAUTH_REQUIRED: 'GRANT_REAUTH_REQUIRED',
  ACCESS_LOST: 'ACCESS_DENIED',
  ACCOUNT_CHANGED: 'ACCESS_UNVERIFIED',
  TARGET_GONE: 'NOT_FOUND',
  CONNECTION_REMOVED: 'NOT_FOUND',
  GENERATION_ADVANCED: 'ACCESS_UNVERIFIED',
};

/** Dependencies required to construct {@link createRunPullReads}. */
export interface RunPullReadsDeps {
  readonly store: RunStore;
  readonly access: RunAccessService;
  readonly identity: AccessIdentity;
  readonly cursorKey: Uint8Array;
  visibleRun(requester: Requester, runId: string): RunRecord;
  now(): number;
}

/**
 * Builds cached live GitHub pull-request inspection (`pull`), HMAC-verified file source/diff
 * previews (`pullFile`), and cache invalidation helpers (`clearRunCaches`).
 */
export function createRunPullReads(deps: RunPullReadsDeps) {
  const { store, access, identity, cursorKey, visibleRun, now } = deps;
  const filesBySha = new Map<string, CachedFiles>();
  const docsBySha = new Map<string, CachedDocs>();
  const livePullCache = new Map<string, { at: number; value: RunPullDto }>();

  const fileProofFor = (runId: string, number: number, baseSnapshot: string, fileId: string) =>
    createHmac('sha256', cursorKey)
      .update(RUN_PULL_FILE_PROOF_PREFIX)
      .update(JSON.stringify([runId, number, baseSnapshot, fileId]))
      .digest();

  function cacheSet<V>(map: Map<string, V>, key: string, value: V): void {
    if (map.size >= MAX_PULL_CACHE_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }

  function invalidateLivePull(runId: string): void {
    for (const key of livePullCache.keys()) {
      if (key.includes(`:${runId}:`)) livePullCache.delete(key);
    }
  }

  function clearRunCaches(runId: string): void {
    invalidateLivePull(runId);
    for (const key of filesBySha.keys()) {
      if (key.startsWith(`${runId}:`)) filesBySha.delete(key);
    }
  }

  async function openRepoPort(run: RunRecord) {
    return access.openRepository ? await access.openRepository(run) : (await access.open(run)).github;
  }

  async function openForLivePull(run: RunRecord) {
    try {
      try {
        return await openRepoPort(run);
      } catch (error) {
        if (
          error instanceof RunAccessLost &&
          error.code === 'GENERATION_ADVANCED' &&
          error.generation !== null
        ) {
          return await openRepoPort({ ...run, connectionGeneration: error.generation });
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof RunAccessLost) throw new ApiFailure(PULL_ACCESS_PROBLEM[error.code]);
      throw error;
    }
  }

  function checkedPullRun(requester: Requester, runId: string) {
    const run = visibleRun(requester, runId);
    const connection = identity.repositoryContext(run.connectionId, requester);
    if (
      !run.pull ||
      !connection ||
      connection.id !== run.connectionId ||
      connection.repoId !== run.repoId ||
      connection.identityId !== run.identityId ||
      connection.repositoryId !== run.providerRepoId ||
      (connection.grantId !== null && connection.provider !== 'github')
    ) {
      throw new ApiFailure('NOT_FOUND');
    }
    if (identity.readGrant(run.connectionId, requester) !== 'valid') {
      throw new ApiFailure('ACCESS_UNVERIFIED');
    }
    return { run, number: run.pull.number, generation: connection.generation };
  }

  return {
    clearRunCaches,
    async pull(requester: Requester, runId: string): Promise<RunPullDto> {
      const run = visibleRun(requester, runId);
      if (run.pull === null) return { pull: null };
      const storedPlanSha = store.revisions(runId).at(-1)?.headSha ?? '';
      const cacheKey = `${requester.id}:${runId}:${run.connectionGeneration}:${storedPlanSha}`;
      const cached = livePullCache.get(cacheKey);
      if (cached && now() - cached.at < LIVE_PULL_CACHE_TTL_MS) return cached.value;
      const github = await openForLivePull(run);
      const live = await github.pull(run.pull.number);
      if (live === null) return { pull: null };
      const paths = documentPaths(run.parentIssueNumber);
      const planSha = storedPlanSha || live.headSha;
      const filesKey = `${runId}:${live.number}:${live.baseRef}:${live.baseSha}:${live.headSha}`;
      const docsKey = `${runId}:${planSha}`;
      const cachedFiles = filesBySha.get(filesKey);
      const cachedDocs = docsBySha.get(docsKey);
      const [fileListing, checkRuns, statuses, docs] = await Promise.all([
        cachedFiles
          ? Promise.resolve(cachedFiles)
          : github.pullFiles(live.number).then((listing) => {
              cacheSet(filesBySha, filesKey, listing);
              return listing;
            }),
        github.checkRuns(live.headSha),
        github.statuses(live.headSha),
        cachedDocs
          ? Promise.resolve(cachedDocs)
          : Promise.all([github.fileAt(paths.plan, planSha), github.fileAt(paths.adr, planSha)]).then(
              ([planDoc, adrDoc]) => {
                const pair: CachedDocs = {
                  plan: clipDoc(planDoc),
                  adr: clipDoc(adrDoc),
                  planTruncated: planDoc !== null && planDoc.length > MAX_LIVE_DOC_CHARS,
                  adrTruncated: adrDoc !== null && adrDoc.length > MAX_LIVE_DOC_CHARS,
                };
                cacheSet(docsBySha, docsKey, pair);
                return pair;
              },
            ),
      ]);
      const items = [
        ...checkRuns.map((c) => ({ name: c.name, status: c.status, conclusion: c.conclusion, url: c.url })),
        ...statuses.map((s) => ({
          name: s.context,
          status: s.state === 'pending' ? 'in_progress' : 'completed',
          conclusion: s.state === 'pending' ? null : s.state === 'success' ? 'success' : 'failure',
          url: s.url,
        })),
      ];
      let passed = 0;
      let failed = 0;
      let pending = 0;
      for (const item of items) {
        if (item.status !== 'completed') pending += 1;
        else if (item.conclusion === 'success') passed += 1;
        else if (item.conclusion !== 'neutral' && item.conclusion !== 'skipped') failed += 1;
      }
      const baseSnapshot = live.baseSha && baseSnapshotFor(live);
      const value: RunPullDto = {
        pull: {
          number: live.number,
          url: live.url,
          title: live.title ?? `Pull request #${live.number}`,
          state: live.state,
          draft: live.draft,
          merged: live.merged,
          mergeable: live.mergeable ?? null,
          mergeableState: live.mergeableState ?? null,
          headRef: live.headRef,
          baseRef: live.baseRef,
          ...(github.reviewedMerge && live.baseSha && { baseSha: live.baseSha }),
          ...(baseSnapshot && { baseSnapshot }),
          headSha: live.headSha,
          additions: live.additions ?? null,
          deletions: live.deletions ?? null,
          changedFiles: live.changedFiles ?? fileListing.files.length,
          files: fileListing.files.slice(0, MAX_LIVE_PULL_FILES).map(({ path, previousPath }) => {
            const row = { path, previousPath };
            if (!baseSnapshot || live.headRepoId !== run.providerRepoId || live.number !== run.pull?.number) {
              return row;
            }
            const fileId = fileIdFor(live, row);
            return {
              ...row,
              fileId,
              fileProof: fileProofFor(runId, live.number, baseSnapshot, fileId).toString('hex'),
            };
          }),
          filesComplete: fileListing.complete && fileListing.files.length <= MAX_LIVE_PULL_FILES,
          checks: { passed, failed, pending, total: items.length, items },
          documents: docs,
        },
      };
      cacheSet(livePullCache, cacheKey, { at: now(), value });
      return value;
    },
    async pullFile(
      requester: Requester,
      runId: string,
      { headSha, baseSnapshot, fileId, fileProof }: RunPullFileQueryDto,
    ): Promise<RunPullFileDto> {
      const { run, number, generation } = checkedPullRun(requester, runId);
      const expected = fileProofFor(runId, number, baseSnapshot, fileId);
      const given = Buffer.from(fileProof, 'hex');
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        throw new ApiFailure('NOT_FOUND');
      }
      const github = await openForLivePull(run);
      const changed = () => {
        invalidateLivePull(runId);
        return new ApiFailure('SNAPSHOT_CHANGED');
      };
      const readRevision = async () => {
        const live = await github.pull(number);
        const current = checkedPullRun(requester, runId);
        if (
          !live ||
          live.number !== number ||
          live.headRepoId !== run.providerRepoId ||
          current.run.connectionId !== run.connectionId ||
          current.run.identityId !== run.identityId ||
          current.run.repoId !== run.repoId
        ) {
          throw new ApiFailure('NOT_FOUND');
        }
        if (
          current.number !== number ||
          current.generation !== generation ||
          !live.baseSha ||
          live.headSha !== headSha ||
          baseSnapshotFor(live) !== baseSnapshot
        ) {
          throw changed();
        }
        return live;
      };
      const before = await readRevision();
      let evidence: RunPullFileDto;
      try {
        evidence = await github.previewPullFile(before, fileId);
      } catch (error) {
        if (error instanceof ApiFailure && error.code === 'NOT_FOUND') await readRevision();
        throw error;
      }
      await readRevision();
      if (evidence.headSha !== headSha || evidence.fileId !== fileId) throw changed();
      return evidence;
    },
  };
}
