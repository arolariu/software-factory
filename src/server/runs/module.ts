import { createHmac } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { ApiDto } from '../../shared/api/schemas.js';
import type { PortalModules, Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import type { TeamRunSettings } from '../management/settings.js';
import { createRunEffects } from '../persistence/run-effects.js';
import { createRunStore } from '../persistence/run-store.js';
import { createRunAccess, type AccessIdentity, type RunAccessService } from './access.js';
import { createRunCapabilities, type CatalogModel } from './capabilities.js';
import { createRunCommands } from './commands.js';
import { createRunEngine } from './engine.js';
import { documentPaths } from './github-managed/documents.js';
import { hydrateCosts } from './hydrate-costs.js';
import { createRunReads } from './reads.js';
import { createPassPromptEnhancer, type PassPromptEnhancer } from './prompt-enhancement.js';
import { isTerminal } from './states.js';
import { RunAccessLost, type AccessLostCode } from './types.js';

export interface RunsOptions { settings(): TeamRunSettings }
type IssueRow = ApiDto<'issue'>['issue'];

const noDefaults: ApiDto<'runDefaults'> = {
  workMode: null, plannerModel: null, implementerModel: null, reviewerModel: null, mergerModel: null,
};

// Team runs for the portal: their routes, the engine the worker loop advances, and what other views read from runs.
export function createRuns(deps: {
  db: SQLite.Database; options: RunsOptions; fetcher: typeof fetch; cursorKey: Uint8Array;
  identity: AccessIdentity & {
    copilotAccounts(requester: Requester): ApiDto<'copilotAccounts'>;
    connections?(requester: Requester): ApiDto<'connections'>;
  };
  enhancePassPrompt?: PassPromptEnhancer;
  // Copilot's catalog, whose models are null while it can't list them.
  catalog?: (requester: Requester, accountId: string) => Promise<Pick<ApiDto<'copilotCatalog'>, 'models'>>;
  access?: RunAccessService; now?: () => number;
}) {
  const { db, options, cursorKey, identity, catalog, now = Date.now } = deps;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const access = deps.access ?? createRunAccess({ identity, fetcher: deps.fetcher });
  const requestKey = createHmac('sha256', cursorKey).update('software-factory/run-requests/v1').digest();

  async function models(requester: Requester, accountId: string): Promise<CatalogModel[]> {
    const listed = catalog && (await catalog(requester, accountId)).models;
    if (!listed) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return listed.map(({ id, name, reasoning, policy }) => ({ id, name, supportedEfforts: reasoning, enabled: policy === 'enabled' }));
  }

  const capabilities = createRunCapabilities({
    settings: options.settings, access: identity.readGrant, copilotAccounts: identity.copilotAccounts, models,
    connection: (requester, connectionId) => identity.repositoryContext(connectionId, requester),
    portsFor: access.forRequester, defaults: (requester) => store.runDefaults(requester.id),
    activePieces: (repoId) => store.activePiecesIn(repoId), now,
  });
  const commands = createRunCommands({ store, effects, capabilities, access: identity.readGrant, requestKey, now });
  const reads = createRunReads({
    store, effects, capabilities, access: identity.readGrant,
    ...(identity.connections && { connections: (requester) => identity.connections!(requester) }),
    cursorKey, now,
  });
  const engine = createRunEngine({
    store, effects, access, requestKey, now,
    offered: (run) => capabilities.offered({ id: run.requesterId }, run.connectionId, run.workMode),
    visualEvidenceEnabled: () => options.settings().visualEvidenceEnabled === true,
  });
  const enhancePassPrompt = deps.enhancePassPrompt ?? createPassPromptEnhancer({
    readCopilotToken: identity.readCopilotToken,
  });

  const maxLiveFiles = 100;
  const maxLiveDocChars = 65_536;
  const maxCacheEntries = 64;
  const livePullTtlMs = 15_000;
  const passConclusions = new Set(['success', 'neutral', 'skipped']);
  const clipDoc = (text: string | null) => text === null ? null : text.slice(0, maxLiveDocChars);

  type CachedFiles = { files: { path: string; previousPath: string | null }[]; complete: boolean };
  type CachedDocs = { plan: string | null; adr: string | null; planTruncated: boolean; adrTruncated: boolean };
  const filesBySha = new Map<string, CachedFiles>();
  const docsBySha = new Map<string, CachedDocs>();
  const livePullCache = new Map<string, { at: number; value: ApiDto<'runPull'> }>();

  function cacheSet<V>(map: Map<string, V>, key: string, value: V) {
    if (map.size >= maxCacheEntries) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }

  function clearRunCaches(runId: string) {
    for (const key of livePullCache.keys()) if (key.includes(`:${runId}:`)) livePullCache.delete(key);
    for (const key of filesBySha.keys()) if (key.startsWith(`${runId}:`)) filesBySha.delete(key);
  }

  const pullAccessProblem: Record<AccessLostCode, ApiFailure['code']> = {
    REAUTH_REQUIRED: 'GRANT_REAUTH_REQUIRED',
    ACCESS_LOST: 'ACCESS_DENIED',
    ACCOUNT_CHANGED: 'ACCESS_UNVERIFIED',
    TARGET_GONE: 'NOT_FOUND',
    CONNECTION_REMOVED: 'NOT_FOUND',
    GENERATION_ADVANCED: 'ACCESS_UNVERIFIED',
  };

  async function openRepoPort(run: NonNullable<ReturnType<typeof store.run>>) {
    return access.openRepository ? await access.openRepository(run) : (await access.open(run)).github;
  }

  async function openForLivePull(run: NonNullable<ReturnType<typeof store.run>>) {
    try {
      try {
        return await openRepoPort(run);
      } catch (error) {
        if (error instanceof RunAccessLost && error.code === 'GENERATION_ADVANCED' && error.generation !== null) {
          return await openRepoPort({ ...run, connectionGeneration: error.generation });
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof RunAccessLost) throw new ApiFailure(pullAccessProblem[error.code]);
      throw error;
    }
  }

  function visibleRun(requester: Requester, runId: string) {
    const run = store.run(runId);
    if (!run || run.requesterId !== requester.id || identity.readGrant(run.connectionId, requester) === 'denied') {
      throw new ApiFailure('NOT_FOUND');
    }
    return run;
  }

  function detail(requester: Requester, runId: string) {
    const result = reads.detail(requester, runId);
    if (engine.mergeActive(runId)) {
      if (result.actions.merge?.available) result.actions.merge = { available: false, reasonCode: 'ACTION_IN_PROGRESS' };
      if (result.actions.additionalPass?.available) {
        result.actions.additionalPass = { available: false, reasonCode: 'ACTION_IN_PROGRESS' };
      }
    }
    return result;
  }

  const port: NonNullable<PortalModules['runs']> = {
    options: capabilities.options,
    start: commands.start,
    // Where runs aren't offered, a connection still lists its requester's active runs, so they can be followed and stopped.
    list(requester, connectionId, query) {
      if (!capabilities.offered(requester, connectionId) &&
        store.runs(requester.id, { connectionId, active: true }, null, 1).length === 0) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return reads.list(requester, connectionId, query);
    },
    overview: reads.overview,
    detail,
    async pull(requester, runId) {
      const run = visibleRun(requester, runId);
      if (run.pull === null) return { pull: null };
      const storedPlanSha = store.revisions(runId).at(-1)?.headSha ?? '';
      const cacheKey = `${requester.id}:${runId}:${run.connectionGeneration}:${storedPlanSha}`;
      const cached = livePullCache.get(cacheKey);
      if (cached && now() - cached.at < livePullTtlMs) return cached.value;
      const github = await openForLivePull(run);
      const live = await github.pull(run.pull.number);
      if (live === null) return { pull: null };
      const paths = documentPaths(run.parentIssueNumber);
      // Read plan preview documents at the stored revision's SHA so the preview matches what Approve launches.
      const planSha = storedPlanSha || live.headSha;
      const filesKey = `${runId}:${live.baseRef}:${live.headSha}`;
      const docsKey = `${runId}:${planSha}`;
      const cachedFiles = filesBySha.get(filesKey);
      const cachedDocs = docsBySha.get(docsKey);
      const [fileListing, checkRuns, statuses, docs] = await Promise.all([
        cachedFiles ? Promise.resolve(cachedFiles) : github.pullFiles(live.number).then((listing) => {
          cacheSet(filesBySha, filesKey, listing);
          return listing;
        }),
        github.checkRuns(live.headSha),
        github.statuses(live.headSha),
        cachedDocs ? Promise.resolve(cachedDocs) : Promise.all([
          github.fileAt(paths.plan, planSha),
          github.fileAt(paths.adr, planSha),
        ]).then(([planDoc, adrDoc]) => {
          const pair: CachedDocs = {
            plan: clipDoc(planDoc),
            adr: clipDoc(adrDoc),
            planTruncated: planDoc !== null && planDoc.length > maxLiveDocChars,
            adrTruncated: adrDoc !== null && adrDoc.length > maxLiveDocChars,
          };
          cacheSet(docsBySha, docsKey, pair);
          return pair;
        }),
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
        else if (item.conclusion && passConclusions.has(item.conclusion)) passed += 1;
        else failed += 1;
      }
      const value: ApiDto<'runPull'> = {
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
          headSha: live.headSha,
          additions: live.additions ?? null,
          deletions: live.deletions ?? null,
          changedFiles: live.changedFiles ?? fileListing.files.length,
          files: fileListing.files.slice(0, maxLiveFiles),
          filesComplete: fileListing.complete && fileListing.files.length <= maxLiveFiles,
          checks: { passed, failed, pending, total: items.length, items },
          documents: docs,
        },
      };
      cacheSet(livePullCache, cacheKey, { at: now(), value });
      return value;
    },
    async enhancePassPrompt(requester, runId, input, signal) {
      const run = visibleRun(requester, runId);
      if (run.workMode !== 'github_managed' || run.state !== 'ready_for_review' || run.pull === null) {
        throw new ApiFailure('ACTION_UNAVAILABLE');
      }
      const github = await openForLivePull(run);
      const pull = await github.pull(run.pull.number);
      if (pull === null || pull.state !== 'open') throw new ApiFailure('ACTION_UNAVAILABLE');
      return enhancePassPrompt(requester, run.copilotAccountId, input, signal);
    },
    async refresh(requester, runId) {
      const run = visibleRun(requester, runId);
      clearRunCaches(runId);
      if (!isTerminal(run.state)) await engine.refreshRun(runId);
      return detail(requester, runId);
    },
    async merge(requester, runId, input) {
      visibleRun(requester, runId);
      clearRunCaches(runId);
      const outcome = await engine.mergeRun(requester.id, runId, input);
      return { statusCode: outcome.status === 'merged' ? 200 : 202, detail: detail(requester, runId) };
    },
    decide: commands.decide,
    async act(requester, runId, input) {
      if (input.action !== 'additional_pass') return commands.act(requester, runId, input);
      if (!('prompt' in input) || !('expectedHeadSha' in input)) throw new ApiFailure('INVALID_REQUEST');
      const initial = commands.prepareAdditionalPass(requester, runId, input);
      if (initial.receipt) return initial.receipt;
      if (engine.mergeActive(runId)) throw new ApiFailure('ACTION_UNAVAILABLE');
      return engine.admitCommand(
        runId,
        () => commands.prepareAdditionalPass(requester, runId, input),
        async (prepared) => {
          if (prepared.receipt) return null;
          const run = prepared.run;
          if (!run?.pull) throw new ApiFailure('ACTION_UNAVAILABLE');
          const github = await openForLivePull(run);
          const pull = await github.pull(run.pull.number);
          if (!pull || pull.state !== 'open' || pull.merged) throw new ApiFailure('ACTION_UNAVAILABLE');
          if (pull.headSha !== input.expectedHeadSha) throw new ApiFailure('PULL_HEAD_CHANGED');
          return pull.number;
        },
        (prepared, pullNumber, stale) => {
          if (prepared.receipt) return prepared.receipt;
          if (stale || pullNumber === null) throw new ApiFailure('ACTION_UNAVAILABLE');
          return commands.admitAdditionalPass(requester, runId, input, pullNumber);
        },
      );
    },
    stop: commands.stop,
    defaults: (requester) => store.runDefaults(requester.id) ?? noDefaults,
    saveDefaults(requester, defaults) {
      store.saveRunDefaults(requester.id, defaults);
      return store.runDefaults(requester.id) ?? noDefaults;
    },
  };

  return {
    port,
    runNext: engine.runNext,
    recoverInterrupted: engine.recoverInterrupted,
    hydrateCosts: (signal: AbortSignal, signalScope: <T>(signal: AbortSignal, work: () => Promise<T>) => Promise<T>) =>
      hydrateCosts({ store, access, signal, now, signalScope }),
    // Names each issue's nonterminal run and keeps Start run from an issue that has one or is a piece of one. An issue says
    // `run: null` only where runs are offered on the connection, so the portal offers Start run only there.
    issueRows(requester: Requester, connectionId: string): (row: IssueRow) => IssueRow {
      const connection = identity.repositoryContext(connectionId, requester);
      if (!connection) return (row) => row;
      const offered = capabilities.offered(requester, connectionId);
      const relate = reads.issueRuns(requester, connectionId, connection.repoId);
      return (row) => {
        const found = relate(row.key);
        const run = found?.run ?? (offered ? null : undefined);
        return { ...row, ...(run !== undefined && { run }), ...(found && { launch: { available: false, reasonCode: found.reasonCode } }) };
      };
    },
    operation: reads.operation,
    activeSessions: reads.activeSessions,
    statistics: reads.statistics,
  };
}
