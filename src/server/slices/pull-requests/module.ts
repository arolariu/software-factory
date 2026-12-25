import type { MaybePromise, Requester } from '../../../shared/core/types.js';
import type {
  PullRequestsQueryDto,
  PullRequestsResponseDto,
} from '../../../shared/slices/pull-requests/schemas.js';
import type { PullRequestRoutesPort } from './routes.js';
import type SQLite from 'better-sqlite3';
import { githubPulls, type HostedAccess } from './github.js';
import { pullReceipts } from './receipts.js';
import { ApiFailure } from '../../core/http/problems.js';

/** Configuration dependencies for {@link createPullRequestsModule}. */
interface PullRequestsModuleOptions {
  db?: SQLite.Database;
  resolve?(owner: Requester, id: string): Promise<HostedAccess | Awaited<ReturnType<NonNullable<PullRequestRoutesPort['manage']>>>>;
  /** Snapshot reader delegated to `repositories.pullRequests`. */
  readPullRequests(
    requester: Requester,
    connectionId: string,
    query: PullRequestsQueryDto,
  ): MaybePromise<PullRequestsResponseDto>;
}

/** Composed `pull-requests` vertical slice module surface. */
interface PullRequestsModule {
  readonly routesPort: PullRequestRoutesPort;
  pullRequests(
    requester: Requester,
    connectionId: string,
    query: PullRequestsQueryDto,
  ): MaybePromise<PullRequestsResponseDto>;
}

/** Constructs the `pull-requests` domain module exposing synced repository pull request snapshots. */
export function createPullRequestsModule(options: PullRequestsModuleOptions): PullRequestsModule {
  const receipts = options.db && pullReceipts(options.db);
  const routesPort: PullRequestRoutesPort = {
    async manage(owner, id) {
      if (!options.resolve || !receipts) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      const access = await options.resolve(owner, id);
      if ('branches' in access) return access;
      return githubPulls(access, receipts, owner.id, id);
    },
    pullRequests: options.readPullRequests,
  };

  return {
    routesPort,
    pullRequests: options.readPullRequests,
  };
}
