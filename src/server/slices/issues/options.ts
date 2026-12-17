import type { Requester } from '../../../shared/core/types.js';
import {
  ISSUE_CREATE_OPTIONS_MAX_PAGE,
  ISSUE_LABEL_MAX_LENGTH,
} from '../../../shared/slices/issues/constants.js';
import type {
  IssueCreateOptionsDto,
  IssueCreateOptionsQueryDto,
} from '../../../shared/slices/issues/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createGitHubRest } from '../../core/provider/github-rest.js';
import { GITHUB_LABELS_PER_PAGE } from './constants.js';
import type { IssueIdentityPort } from './types.js';

/** Races an asynchronous `operation` against `signal`, rejecting immediately when `signal` aborts. */
export async function untilAborted<T>(
  signal: AbortSignal | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  if (!signal) return operation();
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return operation();
      })
      .then(
        (value) => {
          signal.removeEventListener('abort', abort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', abort);
          reject(error);
        },
      );
  });
}

/** Dependencies required to construct {@link createIssueCreateOptionsReader}. */
export interface IssueCreateOptionsDeps {
  readonly identity: Pick<IssueIdentityPort, 'repositoryContext' | 'readGrant' | 'readTokens'>;
  readonly fetcher?: typeof fetch | undefined;
}

/** Signature of the paginated GitHub label-options reader backing `GET /api/connections/:id/issue-create-options`. */
export type IssueCreateOptionsReader = (
  requester: Requester,
  connectionId: string,
  query?: IssueCreateOptionsQueryDto,
  signal?: AbortSignal,
) => Promise<IssueCreateOptionsDto>;

/** Creates the paginated GitHub repository label-options reader for issue creation and label field drafting. */
export function createIssueCreateOptionsReader(
  deps: IssueCreateOptionsDeps,
): IssueCreateOptionsReader {
  const { identity, fetcher: request = fetch } = deps;

  return async (
    requester: Requester,
    connectionId: string,
    query: IssueCreateOptionsQueryDto = {},
    signal?: AbortSignal,
  ): Promise<IssueCreateOptionsDto> => {
    const connection = identity.repositoryContext(connectionId, requester);
    if (!connection) throw new ApiFailure('NOT_FOUND');
    if (connection.provider !== 'github') throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    const access = identity.readGrant(connectionId, requester);
    if (access === 'denied') throw new ApiFailure('ACCESS_DENIED');
    if (access !== 'valid') throw new ApiFailure('ACCESS_UNVERIFIED');
    const { accessToken } = await untilAborted(signal, () =>
      identity.readTokens(connection.grantId, requester),
    );
    const origin =
      connection.target.host === 'github.com'
        ? 'https://api.github.com'
        : `https://api.${connection.target.host}`;
    const owner = encodeURIComponent(connection.target.scope);
    const repo = encodeURIComponent(connection.target.name);
    const fetcher: typeof fetch = (url, options) => {
      const combined =
        signal && options?.signal
          ? AbortSignal.any([signal, options.signal])
          : (signal ?? options?.signal);
      return request(url, { ...options, ...(combined === undefined ? {} : { signal: combined }) });
    };
    const rest = createGitHubRest({ token: accessToken, fetcher, origin });
    const page = Number(query.page ?? '1');
    const { data, link } = await untilAborted(signal, () =>
      rest.request<{ name?: string }[]>(
        'GET',
        `/repos/${owner}/${repo}/labels?per_page=${GITHUB_LABELS_PER_PAGE}${page > 1 ? `&page=${page}` : ''}`,
      ),
    );
    if (!Array.isArray(data)) throw new ApiFailure('PROVIDER_ERROR');
    return {
      labels: [
        ...new Set(
          data
            .map((entry) => (typeof entry?.name === 'string' ? entry.name : ''))
            .filter((name) => name.trim().length > 0 && name.length <= ISSUE_LABEL_MAX_LENGTH),
        ),
      ].slice(0, GITHUB_LABELS_PER_PAGE),
      hasMore: page < ISSUE_CREATE_OPTIONS_MAX_PAGE && /;\s*rel="next"/.test(link ?? ''),
    };
  };
}
