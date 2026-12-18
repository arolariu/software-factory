import { ApiFailure } from '../../core/http/problems.js';
import { rateLimitFailure } from '../../core/provider/http.js';
import { domainOperation, recordAuthFlow } from '../../core/telemetry/domain.js';
import {
  DEVICE_FLOW_HTTP_TIMEOUT_MS,
  DEVICE_USER_CODE_PATTERN,
  GITHUB_DEFAULT_SCOPE,
  GITHUB_DEVICE_APPROVAL_URL,
  GITHUB_DOTCOM_HOST,
  GITHUB_HOSTNAME_PATTERN,
  MAX_DEVICE_FLOW_EXPIRY_SECONDS,
  MAX_TOKEN_LIFETIME_SECONDS,
  OAUTH_DEVICE_GRANT_TYPE,
} from './constants.js';
import type { Tokens } from './types.js';

/** Pinned GitHub browser device-code verification URL (`https://github.com/login/device`). */
export const githubDeviceApproval = GITHUB_DEVICE_APPROVAL_URL;

/** Poll outcome returned by {@link GitHubDeviceFlow.poll}. */
export type DeviceFlowPollResult =
  | { kind: 'pending' | 'slow_down' | 'expired' | 'denied' }
  | { kind: 'authorized'; tokens: Tokens };

/** Creates an RFC 8628 device client pinned to one supported GitHub cloud host. */
export function createGitHubDeviceFlow(fetcher = fetch, clock = Date.now, hostname: string = GITHUB_DOTCOM_HOST) {
  if (!GITHUB_HOSTNAME_PATTERN.test(hostname)) throw new ApiFailure('INVALID_REQUEST');
  const origin = `https://${hostname}`;
  const approvalUrl = `${origin}/login/device`;
  async function post(path: string, data: Record<string, string>): Promise<Record<string, unknown>> {
    const response = await fetcher(`${origin}${path}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(DEVICE_FLOW_HTTP_TIMEOUT_MS),
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(data),
    }).catch(() => {
      throw new ApiFailure('PROVIDER_ERROR');
    });
    const limited = rateLimitFailure(response);
    if (limited) throw limited;
    if (!response.ok && response.status !== 400) throw new ApiFailure('PROVIDER_ERROR');
    const body: unknown = await response.json().catch(() => null);
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new ApiFailure('PROVIDER_ERROR');
    }
    return body as Record<string, unknown>;
  }

  return {
    async start(clientId: string) {
      return domainOperation(
        'auth.device_flow',
        { 'auth.provider': 'github', 'auth.flow_state': 'start' },
        async () => {
          const body = await post('/login/device/code', {
            client_id: clientId,
            scope: GITHUB_DEFAULT_SCOPE,
          });
          const {
            device_code: deviceCode,
            user_code: userCode,
            verification_uri: uri,
            expires_in: expiry,
            interval,
          } = body;
          if (
            typeof deviceCode !== 'string' ||
            !deviceCode ||
            typeof userCode !== 'string' ||
            !DEVICE_USER_CODE_PATTERN.test(userCode) ||
            uri !== approvalUrl ||
            typeof expiry !== 'number' ||
            !Number.isSafeInteger(expiry) ||
            expiry < 1 ||
            typeof interval !== 'number' ||
            !Number.isSafeInteger(interval) ||
            interval < 1 ||
            interval > Math.min(expiry, MAX_DEVICE_FLOW_EXPIRY_SECONDS)
          ) {
            recordAuthFlow('github', 'start_failed');
            throw new ApiFailure('PROVIDER_ERROR');
          }
          recordAuthFlow('github', 'started');
          return {
            deviceCode,
            userCode,
            expiresAt: clock() + Math.min(expiry, MAX_DEVICE_FLOW_EXPIRY_SECONDS) * 1_000,
            intervalMs: interval * 1_000,
          };
        },
        () => false,
        false,
      );
    },
    async poll(clientId: string, deviceCode: string): Promise<DeviceFlowPollResult> {
      return domainOperation(
        'auth.device_flow',
        { 'auth.provider': 'github', 'auth.flow_state': 'poll' },
        async () => {
          const body = await post('/login/oauth/access_token', {
            client_id: clientId,
            device_code: deviceCode,
            grant_type: OAUTH_DEVICE_GRANT_TYPE,
          });
          const error = body['error'];
          if (error === 'authorization_pending') return { kind: 'pending' as const };
          if (error === 'slow_down') return { kind: 'slow_down' as const };
          if (error === 'expired_token') {
            recordAuthFlow('github', 'expired');
            return { kind: 'expired' as const };
          }
          if (error === 'access_denied') {
            recordAuthFlow('github', 'denied');
            return { kind: 'denied' as const };
          }
          const {
            access_token: token,
            refresh_token: refresh,
            expires_in: expiry,
            token_type: tokenType,
          } = body;
          const validType = typeof tokenType === 'string' && tokenType.toLowerCase() === 'bearer';
          const validToken =
            typeof token === 'string' && (token.startsWith('ghu_') || token.startsWith('gho_'));
          const validRefresh =
            refresh === undefined || (typeof refresh === 'string' && refresh.length > 0);
          const validExpiry =
            expiry === undefined ||
            (typeof expiry === 'number' &&
              Number.isSafeInteger(expiry) &&
              expiry >= 1 &&
              expiry <= MAX_TOKEN_LIFETIME_SECONDS);
          if (error !== undefined || !validType || !validToken || !validRefresh || !validExpiry) {
            recordAuthFlow('github', 'poll_failed');
            throw new ApiFailure('PROVIDER_ERROR');
          }
          recordAuthFlow('github', 'authorized');
          return {
            kind: 'authorized' as const,
            tokens: {
              accessToken: token,
              refreshToken: refresh === undefined ? null : refresh,
              expiresAt: expiry === undefined ? null : clock() + expiry * 1_000,
            },
          };
        },
        () => false,
        false,
      );
    },
  };
}

/** GitHub device-authorization client returned by {@link createGitHubDeviceFlow}. */
export type GitHubDeviceFlow = ReturnType<typeof createGitHubDeviceFlow>;
