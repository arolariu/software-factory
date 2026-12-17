import { createHash } from 'node:crypto';
import { ApiFailure } from '../../core/http/problems.js';
import {
  bearerHeaders,
  publicHttpsUrl,
  rateLimitFailure,
  record,
} from '../../core/provider/http.js';
import { domainOperation, recordAuthFlow } from '../../core/telemetry/domain.js';
import {
  GITHUB_INSTALLATION_PAGE_SIZE,
  MAX_GITHUB_INSTALLATION_PAGES,
  MAX_TOKEN_LIFETIME_SECONDS,
  OAUTH_HTTP_TIMEOUT_MS,
  PROVIDER_SUBJECT_PATTERN,
} from './constants.js';
import { isGitHubName } from './github-hosts.js';
import type { Registration, RepoTarget, Tokens } from './types.js';

/** Canonical repository metadata verified through delegated provider access. */
export interface VerifiedRepository {
  id: string;
  host: string;
  scope: string;
  name: string;
  url: string;
}

/** Verified provider identity, token bundle, and optional repository grant returned after OAuth/device proof. */
export interface VerifiedAuthorization {
  subject: string;
  label: string;
  login?: string | null;
  avatarUrl: string | null;
  tokens: Tokens;
  repo?: VerifiedRepository;
}

/** Parameters required to redeem a one-time OAuth authorization code with PKCE. */
export interface Redemption {
  registration: Registration;
  callback: string;
  code: string;
  verifier: string;
  target: RepoTarget | null;
}

type AuthorizationDenialReason =
  | 'ACCESS_DENIED'
  | 'GITHUB_SSO_REQUIRED'
  | 'PROVIDER_POLICY_OR_ACCESS_DENIED'
  | 'GITHUB_APP_INSTALLATION_ACCESS_REQUIRED'
  | 'GITHUB_APP_PERMISSIONS_REQUIRED'
  | 'GITHUB_APP_REPOSITORY_ACCESS_REQUIRED';

export class AuthorizationDenied extends ApiFailure {
  readonly reasonCode: AuthorizationDenialReason;

  constructor(reasonCode: AuthorizationDenialReason) {
    super('ACCESS_DENIED');
    this.reasonCode = reasonCode;
  }
}

/** Raised when an authenticated provider account lacks installation/repository access to the target repo. */
export class RepositoryAuthorizationDenied extends AuthorizationDenied {
  readonly subject: string;

  constructor(subject: string, reasonCode: AuthorizationDenialReason = 'ACCESS_DENIED') {
    super(reasonCode);
    this.subject = subject;
  }
}

/** Builds the PKCE `S256` OAuth authorization redirect URL for `registration`. */
export function authorizationUrl(
  registration: Registration,
  callback: string,
  state: string,
  verifier: string,
): string {
  const url = new URL(registration.authorizeUrl);
  url.search = new URLSearchParams({
    client_id: registration.clientId,
    redirect_uri: callback,
    state,
    response_type: 'code',
    scope: registration.requestedScope,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  }).toString();
  return url.href;
}

function string(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new ApiFailure('PROVIDER_ERROR');
  return value;
}

function optionalLogin(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function subject(value: unknown): string {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  const id = string(value);
  if (!PROVIDER_SUBJECT_PATTERN.test(id)) throw new ApiFailure('PROVIDER_ERROR');
  return id;
}

function lifetimeSeconds(expiry: unknown): number | undefined {
  if (expiry === undefined) return undefined;
  const seconds = typeof expiry === 'number' || typeof expiry === 'string' ? Number(expiry) : NaN;
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > MAX_TOKEN_LIFETIME_SECONDS) {
    throw new ApiFailure('PROVIDER_ERROR');
  }
  return seconds;
}

/** Creates the outbound OAuth token exchange, refresh, profile, and repository-access verification transport. */
export function createOAuthTransport(fetcher = fetch, now = Date.now) {
  async function request(
    url: string,
    options: RequestInit,
    isToken = false,
  ): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await fetcher(url, {
        ...options,
        redirect: 'error',
        signal: AbortSignal.timeout(OAUTH_HTTP_TIMEOUT_MS),
      });
    } catch {
      throw new ApiFailure('PROVIDER_ERROR');
    }
    const limited = rateLimitFailure(response);
    if (limited) throw limited;
    if (response.status === 403 && !isToken) {
      throw new AuthorizationDenied(response.headers.get('x-github-sso')?.split(';', 1)[0]?.trim() === 'required'
        ? 'GITHUB_SSO_REQUIRED' : 'PROVIDER_POLICY_OR_ACCESS_DENIED');
    }
    if (response.status === 401 || response.status === 403) {
      throw new ApiFailure(isToken ? 'PROVIDER_ERROR' : 'ACCESS_DENIED');
    }
    if (response.status === 404) throw new ApiFailure('NOT_FOUND');
    if (!response.ok && !(isToken && response.status === 400)) {
      throw new ApiFailure('PROVIDER_ERROR');
    }
    try {
      return record(await response.json());
    } catch {
      throw new ApiFailure('PROVIDER_ERROR');
    }
  }

  async function exchange(
    registration: Registration,
    parameters: Record<string, string>,
    previous?: Tokens,
  ): Promise<Tokens> {
    const payload = await request(
      registration.tokenUrl,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          client_id: registration.clientId,
          ...(registration.secret !== undefined && { client_secret: registration.secret }),
          ...(registration.provider === 'azure-devops' && { scope: registration.requestedScope }),
          ...parameters,
        }),
      },
      true,
    );
    const error = payload['error'];
    if (
      error === 'invalid_grant' ||
      error === 'bad_verification_code' ||
      error === 'bad_refresh_token'
    ) {
      throw new ApiFailure(previous ? 'ACCESS_DENIED' : 'INVALID_REQUEST');
    }
    if (error !== undefined) throw new ApiFailure('PROVIDER_ERROR');
    if (string(payload['token_type']).toLowerCase() !== 'bearer') {
      throw new ApiFailure('PROVIDER_ERROR');
    }
    const accessToken = string(payload['access_token']);
    if (
      registration.provider === 'github' &&
      !accessToken.startsWith('ghu_') &&
      !(registration.purpose === 'copilot' && accessToken.startsWith('gho_'))
    ) {
      throw new ApiFailure('PROVIDER_ERROR');
    }
    const seconds = lifetimeSeconds(payload['expires_in']);
    const refreshed = payload['refresh_token'];
    return {
      accessToken,
      refreshToken: refreshed === undefined ? previous?.refreshToken ?? null : string(refreshed),
      expiresAt: seconds === undefined ? null : now() + seconds * 1_000,
    };
  }

  type Headers = NonNullable<RequestInit['headers']>;

  async function findInPages(
    origin: string,
    path: string,
    key: string,
    headers: Headers,
    match: (value: unknown) => boolean,
  ) {
    for (let page = 1; page <= MAX_GITHUB_INSTALLATION_PAGES; page += 1) {
      const values = (
        await request(
          `${origin}${path}?per_page=${GITHUB_INSTALLATION_PAGE_SIZE}&page=${page}`,
          { headers },
        )
      )[key];
      if (!Array.isArray(values)) throw new ApiFailure('PROVIDER_ERROR');
      const value: unknown = values.find(match);
      if (value !== undefined) return value;
      if (values.length < GITHUB_INSTALLATION_PAGE_SIZE) return undefined;
    }
    throw new ApiFailure('ACCESS_UNVERIFIED');
  }

  async function githubRepository(
    registration: Registration,
    target: RepoTarget,
    headers: Headers,
  ): Promise<VerifiedRepository> {
    const body = await request(
      `${registration.apiOrigin}/repos/${encodeURIComponent(target.scope)}/${encodeURIComponent(target.name)}`,
      { headers },
    );
    const owner = record(body['owner']);
    const ownerName = string(owner['login']);
    const repoName = string(body['name']);
    if (!isGitHubName(ownerName) || !isGitHubName(repoName)) throw new ApiFailure('PROVIDER_ERROR');
    const ownerId = subject(owner['id']);
    const repoId = subject(body['id']);
    const installation = await findInPages(
      registration.apiOrigin,
      '/user/installations',
      'installations',
      headers,
      (value) => subject(record(record(value)['account'])['id']) === ownerId,
    );
    if (installation === undefined) throw new AuthorizationDenied('GITHUB_APP_INSTALLATION_ACCESS_REQUIRED');
    const installationRecord = record(installation);
    const installedPermissions = record(installationRecord['permissions']);
    if (
      !['issues', 'pull_requests'].every(
        (permission) =>
          installedPermissions[permission] === 'read' ||
          installedPermissions[permission] === 'write',
      )
    ) {
      throw new AuthorizationDenied('GITHUB_APP_PERMISSIONS_REQUIRED');
    }
    const installationId = subject(installationRecord['id']);
    const accessible = await findInPages(
      registration.apiOrigin,
      `/user/installations/${installationId}/repositories`,
      'repositories',
      headers,
      (value) => subject(record(value)['id']) === repoId,
    );
    if (accessible === undefined) throw new AuthorizationDenied('GITHUB_APP_REPOSITORY_ACCESS_REQUIRED');
    return {
      id: repoId,
      scope: ownerId,
      name: repoName,
      host: target.host,
      url: `https://${target.host}/${encodeURIComponent(ownerName)}/${encodeURIComponent(repoName)}`,
    };
  }

  async function azureRepository(
    registration: Registration,
    target: RepoTarget,
    headers: Headers,
  ): Promise<VerifiedRepository> {
    const scope = encodeURIComponent(target.scope);
    const project = encodeURIComponent(target.project ?? '');
    const body = await request(
      `${registration.apiOrigin}/${scope}/${project}/_apis/git/repositories/${encodeURIComponent(target.name)}?api-version=7.1`,
      { headers },
    );
    const projectRecord = record(body['project']);
    const repoName = string(body['name']);
    return {
      id: subject(body['id']),
      scope: subject(projectRecord['id']),
      name: repoName,
      host: target.host,
      url: `${registration.apiOrigin}/${scope}/${encodeURIComponent(string(projectRecord['name']))}/_git/${encodeURIComponent(repoName)}`,
    };
  }

  const repository = (registration: Registration, target: RepoTarget, headers: Headers) =>
    registration.provider === 'github'
      ? githubRepository(registration, target, headers)
      : azureRepository(registration, target, headers);

  async function verifyIdentity(
    registration: Registration,
    tokens: Tokens,
    target: RepoTarget | null,
  ): Promise<VerifiedAuthorization> {
    if (
      registration.provider === 'github' &&
      !tokens.accessToken.startsWith('ghu_') &&
      !(registration.purpose === 'copilot' && tokens.accessToken.startsWith('gho_'))
    ) {
      throw new ApiFailure('PROVIDER_ERROR');
    }
    const headers = bearerHeaders(tokens.accessToken);
    const person = await request(registration.profileUrl, { headers });
    const label =
      registration.provider === 'github'
        ? person['name'] || person['login']
        : person['displayName'];
    const login = registration.provider === 'github' ? optionalLogin(person['login']) : null;
    const account = subject(person['id']);
    const repo =
      target &&
      (await repository(registration, target, headers).catch((error: unknown) => {
        if (
          error instanceof ApiFailure &&
          (error.code === 'ACCESS_DENIED' || error.code === 'NOT_FOUND')
        ) {
          throw new RepositoryAuthorizationDenied(account, error instanceof AuthorizationDenied ? error.reasonCode : 'ACCESS_DENIED');
        }
        throw error;
      }));
    return {
      subject: account,
      label: string(label),
      login,
      avatarUrl: publicHttpsUrl(person['avatar_url']),
      tokens,
      ...(repo && { repo }),
    };
  }

  async function fetchProfileLogin(
    registration: Registration,
    accessToken: string,
  ): Promise<{ login: string | null }> {
    let person: Record<string, unknown>;
    try {
      person = await request(registration.profileUrl, { headers: bearerHeaders(accessToken) });
    } catch (error) {
      if (error instanceof ApiFailure && error.code === 'NOT_FOUND') {
        throw new ApiFailure('PROVIDER_ERROR');
      }
      throw error;
    }
    return { login: registration.provider === 'github' ? optionalLogin(person['login']) : null };
  }

  return {
    verifyIdentity,
    fetchProfileLogin,
    verifyRepository(registration: Registration, target: RepoTarget, accessToken: string) {
      return repository(registration, target, bearerHeaders(accessToken));
    },
    async redeem({
      registration,
      callback,
      code,
      verifier,
      target,
    }: Redemption): Promise<VerifiedAuthorization> {
      return domainOperation(
        'auth.oauth',
        { 'auth.provider': registration.provider, 'auth.flow_state': 'redeem' },
        async () => {
          if (!registration.secret) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
          try {
            const tokens = await exchange(registration, {
              grant_type: 'authorization_code',
              code,
              code_verifier: verifier,
              redirect_uri: callback,
            });
            const verified = await verifyIdentity(registration, tokens, target);
            recordAuthFlow(registration.provider, 'redeemed');
            return verified;
          } catch (error) {
            recordAuthFlow(registration.provider, 'failed');
            throw error;
          }
        },
        () => false,
        false,
      );
    },
    refresh(registration: Registration, previous: Tokens): Promise<Tokens> {
      if (!previous.refreshToken) {
        recordAuthFlow(registration.provider, 'refresh_failed');
        throw new ApiFailure('ACCESS_DENIED');
      }
      const refreshToken = previous.refreshToken;
      return domainOperation(
        'auth.oauth',
        { 'auth.provider': registration.provider, 'auth.flow_state': 'refresh' },
        async () => {
          try {
            const refreshed = await exchange(
              registration,
              { grant_type: 'refresh_token', refresh_token: refreshToken },
              previous,
            );
            recordAuthFlow(registration.provider, 'refreshed');
            return refreshed;
          } catch (error) {
            recordAuthFlow(registration.provider, 'refresh_failed');
            throw error;
          }
        },
        () => false,
        false,
      );
    },
  };
}
