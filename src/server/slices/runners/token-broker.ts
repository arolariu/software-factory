import { domainOperation } from '../../core/telemetry/domain.js';
import type { Tokens } from '../identity/credentials.js';
import type { ActiveRunnerGrant } from '../identity/runner-grants.js';
import {
  COPILOT_REFRESH_THRESHOLD_MS,
  DEFAULT_TOKEN_TTL_SECS,
  GIT_SHA_HEX_PATTERN,
  GITHUB_TOKEN_ENDPOINT,
  GITHUB_TOKEN_REFRESH_TIMEOUT_MS,
  MAX_TOKEN_LIFETIME_SECS,
  PERMANENT_OAUTH_ERRORS,
  TRANSIENT_OAUTH_ERRORS,
} from './constants.js';
import type {
  RunnerGrantsPort,
  TokenGetResult,
  TokenKind,
  TokenPurpose,
} from './types.js';

export {
  COPILOT_REFRESH_THRESHOLD_MS,
  GITHUB_TOKEN_ENDPOINT,
  GITHUB_TOKEN_REFRESH_TIMEOUT_MS,
};

/** Lifecycle event triggering rotation of a lent runner Copilot token. */
export type RotateReason = 'idle' | 'run_stopped' | 'lapsed' | 'unpaired';

/** Machine-readable failure codes thrown by {@link createByocTokenBroker}. */
export type TokenBrokerErrorCode =
  | 'COPILOT_REAUTH_REQUIRED'
  | 'PUSH_NOT_ALLOWED'
  | 'BRANCH_MISMATCH'
  | 'INVALID_HEAD_SHA'
  | 'INVALID_PURPOSE'
  | 'GRANT_CHANGED'
  | 'PROVIDER_ERROR';

/** Typed error raised when BYOC Copilot or repository token issuance fails validation or provider exchange. */
export class TokenBrokerError extends Error {
  readonly code: TokenBrokerErrorCode;

  constructor(code: TokenBrokerErrorCode, message: string) {
    super(message);
    this.name = 'TokenBrokerError';
    this.code = code;
  }
}

/** Current lease attributes verified before issuing `copilot` or `repository` tokens. */
export interface ValidatedLease {
  leaseId: string;
  runId: string;
  epoch: number;
  sessionId: string;
  branchName: string;
  pushBranch: boolean;
}

/** Push-branch effect reservation input recorded before issuing a `push`-scoped repository token. */
export interface ReservePushBranchInput {
  runId: string;
  leaseId: string;
  branch: string;
  headSha: string;
}

/** Input to {@link ByocTokenBroker.issueToken}. */
export interface IssueTokenInput {
  runnerId: string;
  lease: ValidatedLease;
  kind: TokenKind;
  purpose?: TokenPurpose | undefined;
  branch?: string | undefined;
  headSha?: string | undefined;
}

/** Dependencies for {@link createByocTokenBroker}. */
export interface ByocTokenBrokerDeps {
  runnerGrants: Pick<RunnerGrantsPort, 'readGrant' | 'replaceTokens' | 'markNeedsReauth'>;
  githubClientId: string;
  githubClientSecret?: string | undefined;
  githubTokenEndpoint?: string | undefined;
  verifyRepositoryAccess?: ((lease: ValidatedLease) => void | Promise<void>) | undefined;
  readRepositoryToken?: ((lease: ValidatedLease) => Promise<Pick<Tokens, 'accessToken' | 'expiresAt'>>) | undefined;
  reservePushBranch: (input: ReservePushBranchInput) => void | Promise<void>;
  getCopilotTokenLent: (runnerId: string) => boolean;
  setCopilotTokenLent: (runnerId: string, lent: boolean) => void;
  onCopilotRotated?: ((runnerId: string) => void | Promise<void>) | undefined;
  onLog?: ((level: 'warn' | 'error', message: string) => void) | undefined;
  fetcher?: typeof fetch | undefined;
  now?: (() => number) | undefined;
  refreshThresholdMs?: number | undefined;
  refreshTimeoutMs?: number | undefined;
}

/** Single-flight token broker issuing and rotating BYOC runner Copilot and repository tokens (ADR 0022). */
export interface ByocTokenBroker {
  issueToken(input: IssueTokenInput): Promise<TokenGetResult>;
  rotateIfLent(runnerId: string, reason: RotateReason): Promise<void>;
}

interface InFlightOperation {
  kind: 'refresh' | 'rotate';
  promise: Promise<Tokens | null>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseLifetimeSeconds(expiry: unknown): number | undefined {
  if (expiry === undefined) return undefined;
  const seconds = typeof expiry === 'number' || typeof expiry === 'string' ? Number(expiry) : NaN;
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > MAX_TOKEN_LIFETIME_SECS) {
    throw new TokenBrokerError('PROVIDER_ERROR', 'GitHub returned an invalid token lifetime.');
  }
  return seconds;
}

function isAuthRejection(status: number, errorValue: unknown): boolean {
  if (typeof errorValue !== 'string' || errorValue.length === 0) return false;
  if (PERMANENT_OAUTH_ERRORS.has(errorValue)) return true;
  return (status === 400 || status === 401) && !TRANSIENT_OAUTH_ERRORS.has(errorValue);
}

function computeExpiresInSecs(expiresAt: number | null, currentNow: number): number {
  if (expiresAt === null) return DEFAULT_TOKEN_TTL_SECS;
  const remaining = Math.floor((expiresAt - currentNow) / 1_000);
  if (remaining <= 0) {
    throw new TokenBrokerError('PROVIDER_ERROR', 'Issued token is already expired.');
  }
  return remaining;
}

/** Creates the BYOC token broker enforcing single-flight refresh/rotation locks and push-branch reservations. */
export function createByocTokenBroker(deps: ByocTokenBrokerDeps): ByocTokenBroker {
  const {
    runnerGrants,
    githubClientId,
    githubClientSecret,
    verifyRepositoryAccess,
    readRepositoryToken,
    reservePushBranch,
    getCopilotTokenLent,
    setCopilotTokenLent,
    onCopilotRotated,
    onLog,
  } = deps;
  const githubTokenEndpoint = deps.githubTokenEndpoint ?? GITHUB_TOKEN_ENDPOINT;
  const fetcher = deps.fetcher ?? fetch;
  const now = deps.now ?? Date.now;
  const refreshThresholdMs = deps.refreshThresholdMs ?? COPILOT_REFRESH_THRESHOLD_MS;
  const refreshTimeoutMs = deps.refreshTimeoutMs ?? GITHUB_TOKEN_REFRESH_TIMEOUT_MS;

  const inFlight = new Map<string, InFlightOperation>();

  async function postRefresh(previous: Tokens): Promise<Tokens> {
    if (!previous.refreshToken) {
      throw new TokenBrokerError('COPILOT_REAUTH_REQUIRED', 'Runner Copilot grant has no refresh token.');
    }

    let response: Response;
    try {
      response = await fetcher(githubTokenEndpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(refreshTimeoutMs),
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          client_id: githubClientId,
          ...(githubClientSecret !== undefined && { client_secret: githubClientSecret }),
          grant_type: 'refresh_token',
          refresh_token: previous.refreshToken,
        }),
      });
    } catch {
      throw new TokenBrokerError('PROVIDER_ERROR', 'GitHub token refresh request failed.');
    }

    if (response.status !== 200 && response.status !== 400 && response.status !== 401) {
      await response.body?.cancel();
      throw new TokenBrokerError('PROVIDER_ERROR', `GitHub token refresh failed with HTTP ${response.status}.`);
    }

    let rawBody: unknown;
    try {
      rawBody = await response.json();
    } catch {
      throw new TokenBrokerError('PROVIDER_ERROR', 'GitHub token refresh returned invalid JSON.');
    }
    if (!isPlainRecord(rawBody)) {
      throw new TokenBrokerError('PROVIDER_ERROR', 'GitHub token refresh returned an unexpected payload.');
    }

    const oauthError = rawBody['error'];
    if (isAuthRejection(response.status, oauthError)) {
      throw new TokenBrokerError('COPILOT_REAUTH_REQUIRED', 'GitHub rejected the runner Copilot refresh token.');
    }
    if (oauthError !== undefined || response.status !== 200) {
      throw new TokenBrokerError('PROVIDER_ERROR', 'GitHub token refresh returned an error response.');
    }

    const tokenType = rawBody['token_type'];
    if (tokenType !== undefined && (typeof tokenType !== 'string' || tokenType.toLowerCase() !== 'bearer')) {
      throw new TokenBrokerError('PROVIDER_ERROR', 'GitHub token refresh returned an unsupported token type.');
    }

    const accessToken = rawBody['access_token'];
    if (typeof accessToken !== 'string' || !(accessToken.startsWith('ghu_') || accessToken.startsWith('gho_'))) {
      throw new TokenBrokerError('PROVIDER_ERROR', 'GitHub token refresh returned an invalid access token.');
    }

    const refreshed = rawBody['refresh_token'];
    if (refreshed !== undefined && (typeof refreshed !== 'string' || refreshed.length === 0)) {
      throw new TokenBrokerError('PROVIDER_ERROR', 'GitHub token refresh returned an invalid refresh token.');
    }

    const lifetimeSecs = parseLifetimeSeconds(rawBody['expires_in']);
    return {
      accessToken,
      refreshToken: refreshed === undefined ? previous.refreshToken : refreshed,
      expiresAt: lifetimeSecs === undefined ? null : now() + lifetimeSecs * 1_000,
    };
  }

  async function notifyRotated(runnerId: string): Promise<void> {
    if (!onCopilotRotated) return;
    try {
      await onCopilotRotated(runnerId);
    } catch {
      onLog?.('warn', `Failed to notify runner Copilot token rotation (runnerId=${runnerId})`);
    }
  }

  function registerInFlight<T extends Tokens | null>(
    runnerId: string,
    kind: InFlightOperation['kind'],
    promise: Promise<T>,
  ): Promise<T> {
    const entry: InFlightOperation = { kind, promise };
    inFlight.set(runnerId, entry);
    const cleanup = () => {
      if (inFlight.get(runnerId) === entry) {
        inFlight.delete(runnerId);
      }
    };
    void promise.then(cleanup, cleanup);
    return promise;
  }

  function startRefresh(runnerId: string, grant: ActiveRunnerGrant): Promise<Tokens> {
    const promise = (async (): Promise<Tokens> => {
      try {
        const nextTokens = await postRefresh(grant.tokens);
        const replaced = runnerGrants.replaceTokens(runnerId, grant.grantId, nextTokens);
        if (!replaced) {
          throw new TokenBrokerError('GRANT_CHANGED', 'Runner Copilot grant changed during token refresh.');
        }
        setCopilotTokenLent(runnerId, true);
        await notifyRotated(runnerId);
        return nextTokens;
      } catch (error) {
        if (error instanceof TokenBrokerError && error.code === 'COPILOT_REAUTH_REQUIRED') {
          runnerGrants.markNeedsReauth(runnerId, grant.grantId);
        }
        throw error;
      }
    })();
    return registerInFlight(runnerId, 'refresh', promise);
  }

  function startRotation(runnerId: string, reason: RotateReason): Promise<Tokens | null> {
    const promise = (async (): Promise<Tokens | null> => {
      let activeGrantId: string | null = null;
      try {
        const grant = runnerGrants.readGrant(runnerId);
        if (!grant) {
          setCopilotTokenLent(runnerId, false);
          return null;
        }
        activeGrantId = grant.grantId;
        const nextTokens = await postRefresh(grant.tokens);
        const replaced = runnerGrants.replaceTokens(runnerId, grant.grantId, nextTokens);
        if (!replaced) {
          if (runnerGrants.readGrant(runnerId) === null) {
            setCopilotTokenLent(runnerId, false);
          }
          onLog?.('warn', `Runner Copilot rotation skipped after concurrent grant change (runnerId=${runnerId}, reason=${reason})`);
          return null;
        }
        setCopilotTokenLent(runnerId, false);
        await notifyRotated(runnerId);
        return nextTokens;
      } catch (error) {
        if (error instanceof TokenBrokerError && error.code === 'COPILOT_REAUTH_REQUIRED' && activeGrantId !== null) {
          runnerGrants.markNeedsReauth(runnerId, activeGrantId);
          setCopilotTokenLent(runnerId, false);
        }
        const code = error instanceof TokenBrokerError ? error.code : 'UNEXPECTED';
        onLog?.('warn', `Best-effort runner Copilot rotation failed (runnerId=${runnerId}, reason=${reason}, code=${code})`);
        return null;
      }
    })();
    return registerInFlight(runnerId, 'rotate', promise);
  }

  async function issueCopilotToken(runnerId: string, purpose: TokenPurpose | undefined): Promise<TokenGetResult> {
    if (purpose !== undefined && purpose !== 'initial' && purpose !== 'refresh') {
      throw new TokenBrokerError('INVALID_PURPOSE', 'Invalid purpose for Copilot token request.');
    }

    while (true) {
      const existing = inFlight.get(runnerId);
      if (!existing) break;
      const awaited = await existing.promise;
      if (awaited !== null) {
        const expiresInSecs = computeExpiresInSecs(awaited.expiresAt, now());
        setCopilotTokenLent(runnerId, true);
        return { token: awaited.accessToken, expiresInSecs };
      }
    }

    const grant = runnerGrants.readGrant(runnerId);
    if (!grant) {
      throw new TokenBrokerError('COPILOT_REAUTH_REQUIRED', 'Runner has no active Copilot grant.');
    }

    const needsRefresh = grant.tokens.expiresAt !== null && grant.tokens.expiresAt - now() < refreshThresholdMs;
    const tokens = needsRefresh ? await startRefresh(runnerId, grant) : grant.tokens;
    const expiresInSecs = computeExpiresInSecs(tokens.expiresAt, now());
    if (!needsRefresh) {
      setCopilotTokenLent(runnerId, true);
    }
    return { token: tokens.accessToken, expiresInSecs };
  }

  async function issueRepositoryToken(input: IssueTokenInput): Promise<TokenGetResult> {
    const purpose = input.purpose ?? 'clone';
    if (purpose !== 'clone' && purpose !== 'push') {
      throw new TokenBrokerError('INVALID_PURPOSE', 'Invalid purpose for repository token request.');
    }

    if (verifyRepositoryAccess) {
      await verifyRepositoryAccess(input.lease);
    }

    if (purpose === 'push') {
      if (!input.lease.pushBranch) {
        throw new TokenBrokerError('PUSH_NOT_ALLOWED', 'Lease does not permit pushing to the repository.');
      }
      if (typeof input.branch !== 'string' || input.branch.length === 0 || input.branch !== input.lease.branchName) {
        throw new TokenBrokerError('BRANCH_MISMATCH', 'Requested push branch does not match the lease branch.');
      }
      if (typeof input.headSha !== 'string' || !GIT_SHA_HEX_PATTERN.test(input.headSha)) {
        throw new TokenBrokerError('INVALID_HEAD_SHA', 'Push token request requires a valid commit SHA.');
      }
      await reservePushBranch({
        runId: input.lease.runId,
        leaseId: input.lease.leaseId,
        branch: input.branch,
        headSha: input.headSha,
      });
    }

    if (readRepositoryToken) {
      const repoTokens = await readRepositoryToken(input.lease);
      if (typeof repoTokens.accessToken !== 'string' || repoTokens.accessToken.length === 0) {
        throw new TokenBrokerError('PROVIDER_ERROR', 'Repository connection returned an empty access token.');
      }
      const expiresInSecs = computeExpiresInSecs(repoTokens.expiresAt, now());
      return { token: repoTokens.accessToken, expiresInSecs };
    }

    return issueCopilotToken(input.runnerId, 'initial');
  }

  return {
    async issueToken(input: IssueTokenInput): Promise<TokenGetResult> {
      return domainOperation(
        'byoc.token',
        {
          'runner.id': input.runnerId,
          'run.id': input.lease.runId,
          'byoc.event': input.kind,
          'byoc.state': input.purpose ?? 'default',
          'byoc.token_kind': input.kind,
          'byoc.token_purpose': input.purpose ?? 'default',
        },
        async () => {
          if (input.kind === 'copilot') {
            return issueCopilotToken(input.runnerId, input.purpose);
          }
          return issueRepositoryToken(input);
        },
        () => false,
        false,
      );
    },

    async rotateIfLent(runnerId: string, reason: RotateReason): Promise<void> {
      while (true) {
        const existing = inFlight.get(runnerId);
        if (!existing) break;
        await existing.promise.catch(() => null);
        if (existing.kind === 'rotate') return;
      }

      if (!getCopilotTokenLent(runnerId)) return;
      await domainOperation(
        'byoc.token',
        {
          'runner.id': runnerId,
          'byoc.event': 'rotate',
          'reason.code': reason,
          'byoc.token_kind': 'copilot',
          'byoc.token_purpose': 'rotate',
        },
        async () => {
          await startRotation(runnerId, reason);
        },
        () => false,
        false,
      );
    },
  };
}
