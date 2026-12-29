import type {
  IssueDetailDto,
  IssueRowDto,
  IssueUpdatedDto,
  UpdateIssueDto,
} from '../../../shared/slices/issues/schemas.js';
import type { Requester } from '../../../shared/core/types.js';
import type { PullRequestRowDto } from '../../../shared/slices/pull-requests/schemas.js';
import type { SnapshotRefreshRequestDto } from '../../../shared/slices/repositories/schemas.js';
import type { ApiFailure } from '../../core/http/problems.js';
import type { IdentityProvider, RepoTarget } from '../identity/types.js';

/** Resolved connection context and grant metadata authorizing provider operations on one repository. */
export interface RepositoryAccess {
  id: string;
  repoId: string;
  generation: number;
  grantId: string;
  provider: IdentityProvider;
  repositoryId: string;
  scope: string;
  target: RepoTarget;
  subject?: string;
}

/** Filesystem authorization never supplies an OAuth grant to a hosted adapter. */
export type BoundRepositoryAccess = RepositoryAccess | (Omit<RepositoryAccess, 'provider' | 'grantId'> & {
  provider: 'local_git';
  grantId: null;
  identityId: string;
  targetBranch: string;
  runModes: readonly ['factory_managed'];
});

/** Editable work-item capability and field metadata returned by `GET /api/connections/:id/issues/:key`. */
export type IssueEdit = IssueDetailDto['edit'];

/** Sparse work-item field patch accepted by `PATCH /api/connections/:id/issues/:key`. */
export type IssueChanges = UpdateIssueDto['changes'] & { state?: 'open' | 'closed' };

/** Derived work-item view bucket indexed into `repository_rows.view_state`. */
export type IssueView = 'open' | 'closed' | 'archived';
export type SnapshotSource = SnapshotRefreshRequestDto['source'];

/** Platform-agnostic repository read/edit provider contract implemented for GitHub and Azure DevOps. */
export interface RepositoryProvider {
  issues(): Promise<IssueRowDto[]>;
  pullRequests(): Promise<PullRequestRowDto[]>;
  issue(key: string, limit: number, cursor: string | null): Promise<IssueDetailDto>;
  editWorkItem?(key: string): Promise<IssueEdit>;
  normalizeWorkItemChanges?(changes: IssueChanges): IssueChanges;
  updateWorkItem?(key: string, expectedRevision: string, changes: IssueChanges): Promise<IssueRowDto>;
  findUpdatedWorkItem?(key: string, changes: IssueChanges): Promise<IssueRowDto | null>;
}

/** Synchronous and asynchronous access-verification callbacks supplied by `slices/identity`. */
export interface RepositoryAccessPorts {
  resolve(id: string, requester: Requester): BoundRepositoryAccess | undefined;
  readGrant(id: string, requester: Requester): 'valid' | 'denied' | 'unverified';
  verify(connection: BoundRepositoryAccess, requester: Requester): Promise<void>;
  deny(id: string, requester: Requester, generation: number): void;
  recordVerification(id: string, requester: Requester, generation: number): void;
}

/** Which work items were created in the factory. The artifacts slice keeps that record. */
export interface FactoryWorkItems {
  listWorkItemKeysCreatedInFactory(connectionId: string): Set<string>;
  getWorkItem(connectionId: string, workItemKey: string): { createdInFactory: boolean } | undefined;
}

/** Optional artifact-branch inspection/provisioning hooks triggered after successful repository Sync. */
export interface ArtifactBranchSyncHooks {
  hasBranch?(requester: Requester, connectionId: string): boolean;
  inspect(requester: Requester, connectionId: string): Promise<void>;
  ensure(requester: Requester, connectionId: string): Promise<void>;
}

/** Automatic Sync recovery policy for `unavailable` repository snapshots. */
export interface RepositoryAutoSyncPolicy {
  enabled: boolean;
  cooldownMs: number;
}

/** Idempotent reservation/replay state returned by {@link IssueUpdatesPort.begin}. */
export type StartedIssueUpdate =
  | { state: 'perform'; id: string }
  | { state: 'confirmed'; result: IssueUpdatedDto }
  | { state: 'failed'; code: ApiFailure['code'] }
  | { state: 'uncertain' }
  | { state: 'pending' };

/** Narrow synchronous ledger port decoupling `repository_issue_updates` ownership from `slices/repositories`. */
export interface IssueUpdatesPort {
  dispatchCreation(id: string): void;
  pendingCreation(requester: Requester, connectionId: string, workItemKey: string, fingerprint?: string): string | undefined;
  begin(
    requester: Requester,
    input: {
      connectionId: string;
      connectionGeneration: number;
      workItemKey: string;
      requestId: string;
      fingerprint: string;
    },
  ): StartedIssueUpdate;
  existing(
    requester: Requester,
    requestId: string,
    fingerprint: string,
  ): { id: string; createdAt: number; state: StartedIssueUpdate['state']; result: StartedIssueUpdate } | undefined;
  confirm(id: string, providerRef: string, value: IssueUpdatedDto): void;
  fail(id: string, code: ApiFailure['code']): void;
  uncertain(id: string, code: ApiFailure['code']): void;
  recoverInterrupted(): number;
}

/** Indexed documentation or ADR file excerpt retrieved from a GitHub repository tree. */
export interface RepositoryDocumentationEntry {
  path: string;
  kind: 'docs' | 'adr';
  title: string | null;
  excerpt: string;
  fingerprint: string;
  depth: number;
}

/** Budget overrides for {@link selectRepositoryDocumentation}. */
export interface RepositoryDocumentationSelectionOptions {
  maxFiles?: number;
  maxCharacters?: number;
  maxExcerptCharacters?: number;
}

/** Result returned by `createGitHubDocumentation().index(...)`. */
export interface RepositoryDocumentationIndex {
  entries: readonly RepositoryDocumentationEntry[];
  cache: 'hit' | 'miss' | 'unavailable';
  durationMs: number;
}

/** Target GitHub repository coordinate passed to `createGitHubDocumentation().index(...)`. */
export interface GitHubDocumentationSource {
  connectionId: string;
  repositoryId: string;
  host: string;
  ref?: string;
}

/** Resource and timeout bounds configuring `createGitHubDocumentation`. */
export interface GitHubDocumentationOptions {
  fetcher?: typeof fetch;
  deadlineMs?: number;
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxDepth?: number;
  maxTreeEntries?: number;
  maxRequests?: number;
  maxResponseBytes?: number;
  maxNetworkBytes?: number;
  maxExcerptCharacters?: number;
}
