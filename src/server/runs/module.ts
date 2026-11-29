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
import { createRunReads } from './reads.js';
import { createWorkMode } from './work-modes.js';

export interface RunsOptions { settings(): TeamRunSettings }
type IssueRow = ApiDto<'issue'>['issue'];

const noDefaults: ApiDto<'runDefaults'> = { workMode: null, plannerModel: null, implementerModel: null, reviewerModel: null };

// Team runs for the portal: their routes, the engine the worker loop advances, and what other views read from runs.
export function createRuns(deps: {
  db: SQLite.Database; options: RunsOptions; fetcher: typeof fetch; cursorKey: Uint8Array;
  identity: AccessIdentity & { copilotAccounts(requester: Requester): ApiDto<'copilotAccounts'> };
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
  const reads = createRunReads({ store, effects, access: identity.readGrant, cursorKey, now });
  const engine = createRunEngine({
    store, effects, access, workModes: createWorkMode, now,
    offered: (run) => capabilities.offered({ id: run.requesterId }, run.connectionId, run.workMode),
  });

  const port: NonNullable<PortalModules['runs']> = {
    options: capabilities.options,
    start: commands.start,
    // Where runs aren't offered, a connection still lists its requester's active runs, so they can be followed and stopped.
    list(requester, connectionId, query) {
      if (!capabilities.offered(requester, connectionId) &&
        store.runs(requester.id, { connectionId, active: true }, null, 1).length === 0) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return reads.list(requester, connectionId, query);
    },
    detail: reads.detail,
    decide: commands.decide,
    act: commands.act,
    stop: commands.stop,
    defaults: (requester) => store.runDefaults(requester.id) ?? noDefaults,
    saveDefaults(requester, defaults) {
      store.saveRunDefaults(requester.id, defaults);
      return defaults;
    },
  };

  return {
    port,
    runNext: engine.runNext,
    recoverInterrupted: engine.recoverInterrupted,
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
