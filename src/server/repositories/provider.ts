import type { ApiDto } from '../../shared/api/schemas.js';
import type { IssueActionPlan } from '../../shared/api/issue-actions.js';
import type { IdentityProvider, RepoTarget } from '../identity/github-hosts.js';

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

export type IssueRow = NonNullable<ApiDto<'issues'>['items']>[number];
export type PullRequestRow = NonNullable<ApiDto<'pullRequests'>['items']>[number];
export type CheckRow = NonNullable<ApiDto<'checks'>['items']>['items'][number];
export type RepositoryCapability = IssueRow['triage'];

export interface RepositoryIssueEffect {
  id: string;
  connectionId: string;
  requestId: string;
  connectionGeneration: number;
  issueKey: string;
  expectedRevision: string;
  plan: IssueActionPlan;
  state: 'reserved' | 'in_flight' | 'confirmed' | 'uncertain' | 'failed';
  stage: 'none' | 'duplicate_comment_confirmed';
  providerRef: string | null;
  problemCode: string | null;
  reservedAt: number;
  updatedAt: number;
}

export interface RepositoryProvider {
  issues(): Promise<IssueRow[]>;
  pullRequests(): Promise<PullRequestRow[]>;
  issue(key: string, limit: number, cursor: string | null): Promise<ApiDto<'issue'>>;
  checks(key: string, revision: string): Promise<ApiDto<'checks'>>;
  issueActionCapability(): Promise<RepositoryCapability>;
  applyIssueAction(effect: RepositoryIssueEffect): Promise<{ providerRef: string; issue: IssueRow }>;
  reconcileIssueAction(effect: RepositoryIssueEffect): Promise<{ state: 'confirmed'; providerRef: string; issue?: IssueRow } |
    { state: 'absent' | 'unknown' | 'duplicate_comment_confirmed' }>;
}
