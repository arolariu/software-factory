import type { MaybePromise, Requester } from '../../../shared/core/types.js';
import type {
  PullRequestsQueryDto,
  PullRequestsResponseDto,
} from '../../../shared/slices/pull-requests/schemas.js';
import type { PullRequestRoutesPort } from './routes.js';

/** Configuration dependencies for {@link createPullRequestsModule}. */
export interface PullRequestsModuleOptions {
  /** Snapshot reader delegated to `repositories.pullRequests`. */
  readPullRequests(
    requester: Requester,
    connectionId: string,
    query: PullRequestsQueryDto,
  ): MaybePromise<PullRequestsResponseDto>;
}

/** Composed `pull-requests` vertical slice module surface. */
export interface PullRequestsModule {
  readonly routesPort: PullRequestRoutesPort;
  pullRequests(
    requester: Requester,
    connectionId: string,
    query: PullRequestsQueryDto,
  ): MaybePromise<PullRequestsResponseDto>;
}

/** Constructs the `pull-requests` domain module exposing synced repository pull request snapshots. */
export function createPullRequestsModule(options: PullRequestsModuleOptions): PullRequestsModule {
  const routesPort: PullRequestRoutesPort = {
    pullRequests: options.readPullRequests,
  };

  return {
    routesPort,
    pullRequests: options.readPullRequests,
  };
}
