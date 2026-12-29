import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import type { ArtifactBranchStatus } from '../../../shared/slices/artifacts/schemas.js';
import type {
  ConnectionsDto,
  OperationAcceptedDto,
  OperationDto,
} from '../../../shared/slices/repositories/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createAccessChecks } from './access-checks.js';
import { createRepositoryProvider } from './adapters.js';
import { numeric } from './client.js';
import { PORTAL_DOC_DEADLINE_MS } from './constants.js';
export {
  DOC_MAX_DEPTH, DOC_MAX_EXCERPT_CHARACTERS, DOC_MAX_FILE_BYTES, DOC_MAX_FILES, DOC_MAX_TOTAL_BYTES,
  DOC_MAX_TREE_ENTRIES, DOC_HEADING_MAX_LENGTH,
} from './constants.js';
import { createCursorCodec } from './cursors.js';
import {
  createGitHubDocumentation,
  type GitHubDocumentationService,
} from './documentation/github-documentation.js';
import {
  selectRepositoryDocumentation,
  type RepositoryDocumentationEntry,
} from './documentation/selection.js';
import type { RepositoryRoutesPort } from './routes.js';
import {
  createRepositoryService,
  defaultRepositoryAutoSyncPolicy,
  parseRepositoryAutoSyncPolicy,
  validateIssueChanges,
  type RepositoryService,
  type RepositoryServiceOptions,
} from './sync.js';
import type {
  ArtifactBranchSyncHooks,
  FactoryWorkItems,
  IssueUpdatesPort,
  RepositoryAccess,
  RepositoryAccessPorts,
  RepositoryAutoSyncPolicy,
  RepositoryProvider,
  StartedIssueUpdate,
} from './types.js';

export {
  createCursorCodec,
  defaultRepositoryAutoSyncPolicy,
  numeric,
  parseRepositoryAutoSyncPolicy,
  selectRepositoryDocumentation,
  validateIssueChanges,
  type GitHubDocumentationService,
  type IssueUpdatesPort,
  type RepositoryAccess,
  type RepositoryAutoSyncPolicy,
  type RepositoryDocumentationEntry,
  type StartedIssueUpdate,
};

/** Configuration dependencies required to construct {@link createRepositoriesModule}. */
interface RepositoriesModuleOptions {
  readonly db: SQLite.Database;
  readonly cursorKey: Uint8Array;
  readonly fetcher?: typeof fetch | undefined;
  readonly now?: (() => number) | undefined;
  readonly automaticSync?: RepositoryAutoSyncPolicy | undefined;
  readonly documentationDeadlineMs?: number | undefined;
  listIdentityConnections(requester: Requester): ConnectionsDto;
  readArtifactBranches(requester: Requester): ReadonlyMap<string, ArtifactBranchStatus | null>;
  readonly access: RepositoryAccessPorts & {
    checkedAt(id: string, requester: Requester): number | null;
  };
  readAccessToken(grantId: string, requester: Requester): Promise<string>;
  readonly provider?: RepositoryServiceOptions['provider'] | undefined;
  readonly localProvider?: ((id: string, requester: Requester) => RepositoryProvider) | undefined;
  readonly inspectLocal?: ((id: string, requester: Requester) => Promise<string>) | undefined;
  readonly artifactBranchHooks?: ArtifactBranchSyncHooks | undefined;
  readonly metadata?: FactoryWorkItems | undefined;
  readonly issueUpdates?: IssueUpdatesPort | undefined;
}

/** Composed `repositories` vertical slice module surface. */
interface RepositoriesModule {
  readonly service: RepositoryService;
  readonly documentation: GitHubDocumentationService;
  readonly routesPort: RepositoryRoutesPort;
  connections(requester: Requester): ConnectionsDto;
  checkAccess(requester: Requester, connectionId: string | null): Promise<ConnectionsDto>;
  sync(
    requester: Requester,
    connectionId: string,
    options?: { provisionArtifactBranch?: boolean },
  ): OperationAcceptedDto;
  read(requester: Requester, operationId: string): OperationDto;
}

/**
 * Constructs the `repositories` domain module composing provider adapters, snapshot Sync,
 * access checks, documentation indexing, and connection listing.
 */
export function createRepositoriesModule(options: RepositoriesModuleOptions): RepositoriesModule {
  const {
    db,
    cursorKey,
    fetcher = fetch,
    now = Date.now,
    automaticSync = defaultRepositoryAutoSyncPolicy,
    documentationDeadlineMs = PORTAL_DOC_DEADLINE_MS,
  } = options;

  const documentation = createGitHubDocumentation({
    fetcher,
    deadlineMs: documentationDeadlineMs,
  });

  const service = createRepositoryService({
    db,
    cursorKey,
    now,
    automaticSync,
    access: options.access,
    provider:
      options.provider ??
      (async (connection, requester) => {
        if (connection.grantId === null) {
          if (!options.localProvider) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
          return options.localProvider(connection.id, requester);
        }
        const accessToken = await options.readAccessToken(connection.grantId, requester);
        return createRepositoryProvider(connection, accessToken, async (url, init) => {
          if (init?.method === 'PATCH') {
            const current = options.access.resolve(connection.id, requester);
            if (!current || current.generation !== connection.generation || current.grantId !== connection.grantId ||
              current.repositoryId !== connection.repositoryId || options.access.readGrant(connection.id, requester) === 'denied') {
              throw new ApiFailure('ACCESS_UNVERIFIED');
            }
          }
          return fetcher(url, init);
        });
      }),
    artifactBranchHooks: options.artifactBranchHooks,
    metadata: options.metadata,
    issueUpdates: options.issueUpdates,
  });

  function connections(requester: Requester): ConnectionsDto {
    const base = options.listIdentityConnections(requester);
    const artifactBranches = options.readArtifactBranches(requester);
    return {
      items: base.items.map((item) => ({
        ...item,
        artifactBranch: artifactBranches.get(item.id) ?? null,
      })),
    };
  }

  const checkAccess = createAccessChecks({
    connections,
    resolve: options.access.resolve,
    checkedAt: options.access.checkedAt,
    async verify(connection, requester) {
      if (connection.grantId !== null) return options.access.verify(connection, requester);
      if (!options.inspectLocal) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      await options.inspectLocal(connection.id, requester);
    },
    deny: options.access.deny,
    recordVerification: options.access.recordVerification,
    now,
  });

  function sync(
    requester: Requester,
    connectionId: string,
    syncOptions?: { provisionArtifactBranch?: boolean },
  ): OperationAcceptedDto {
    const receipt = service.sync(requester, connectionId, syncOptions);
    documentation.invalidate(connectionId);
    return receipt;
  }

  const routesPort: RepositoryRoutesPort = {
    connections,
    checkAccess,
    sync,
    read: service.read,
  };

  return {
    service,
    documentation,
    routesPort,
    connections,
    checkAccess,
    sync,
    read: service.read,
  };
}
