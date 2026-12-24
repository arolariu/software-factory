import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import {
  AUTHORIZATION_INTENT_KINDS,
  AUTHORIZATION_PROVIDERS,
  COPILOT_ACCOUNT_STATES,
  COPILOT_CREDITS_UNIT,
  COPILOT_ENTITLEMENT_STATES,
  COPILOT_MODEL_POLICIES,
  COPILOT_QUOTA_KINDS,
  COPILOT_QUOTA_UNIT,
  COPILOT_TOKEN_PRICING_UNITS,
  IDENTITY_PROVIDERS,
  MIN_TOKEN_PRICING_BATCH_SIZE,
} from './constants.js';
import {
  AuthorizationIntentSchema,
  AuthorizationStartedResponse,
  CallbackQuery,
  CopilotAccountsResponse,
  CopilotCatalogResponse,
  CopilotDefaultRequest,
  CsrfResponse,
  GitHubHostsResponse,
  IdentityPersonSchema,
  IdentitySchemas,
  MeResponse,
  ProviderPathParams,
} from './schemas.js';

describe('shared identity slice constants and schemas', () => {
  it('exports canonical identity slice wire constants', () => {
    expect(AUTHORIZATION_PROVIDERS).toEqual(['github', 'azure-devops']);
    expect(IDENTITY_PROVIDERS).toEqual(['github', 'azure_devops']);
    expect(AUTHORIZATION_INTENT_KINDS).toEqual([
      'sign_in',
      'connect',
      'reconnect',
      'link_copilot',
      'reconnect_copilot',
    ]);
    expect(COPILOT_ACCOUNT_STATES).toEqual(['connected', 'needs_auth']);
    expect(COPILOT_ENTITLEMENT_STATES).toEqual(['verified', 'unavailable', 'unverified']);
    expect(COPILOT_MODEL_POLICIES).toEqual(['enabled', 'disabled', 'unconfigured', 'unknown']);
    expect(COPILOT_TOKEN_PRICING_UNITS).toEqual(['ai_credits', 'nano_aiu']);
    expect(COPILOT_QUOTA_KINDS).toEqual(['chat', 'completions', 'premium_interactions']);
    expect(COPILOT_QUOTA_UNIT).toBe('requests');
    expect(COPILOT_CREDITS_UNIT).toBe('ai_credits');
    expect(MIN_TOKEN_PRICING_BATCH_SIZE).toBe(1);
    expect(IdentitySchemas.authorizationIntent).toBe(AuthorizationIntentSchema);
  });

  it('validates provider path, OAuth callback query, CSRF, hosts, and /api/me responses', () => {
    expect(Value.Check(ProviderPathParams, { provider: 'github' })).toBe(true);
    expect(Value.Check(ProviderPathParams, { provider: 'azure-devops' })).toBe(true);
    expect(Value.Check(ProviderPathParams, { provider: 'azure_devops' })).toBe(false);
    expect(Value.Check(ProviderPathParams, { provider: 'github', extra: 1 })).toBe(false);

    expect(Value.Check(CallbackQuery, { state: 'state-1', code: 'auth-code' })).toBe(true);
    expect(Value.Check(CallbackQuery, { state: 'state-1', code: 'auth-code', session_state: 'entra-extra' })).toBe(true);
    expect(Value.Check(CallbackQuery, { state: 'state-1', error: 'access_denied' })).toBe(true);
    expect(Value.Check(CallbackQuery, { state: 'state-1', code: 'c', error: 'access_denied' })).toBe(false);
    expect(Value.Check(CallbackQuery, { state: '', code: 'c' })).toBe(false);

    expect(Value.Check(CsrfResponse, { csrfToken: 'opaque-token' })).toBe(true);
    expect(Value.Check(CsrfResponse, { csrfToken: '' })).toBe(false);
    expect(Value.Check(CsrfResponse, { csrfToken: 'opaque-token', sessionId: 'leak' })).toBe(false);

    expect(Value.Check(GitHubHostsResponse, { items: [{ id: 'github.com', label: 'GitHub', hostname: 'github.com' }] })).toBe(true);
    expect(Value.Check(IdentityPersonSchema, { id: 'u1', displayName: 'Owner' })).toBe(true);

    expect(
      Value.Check(MeResponse, {
        user: { id: 'u1', displayName: 'Owner', avatarUrl: null },
        accounts: [
          {
            id: 'acc-1',
            provider: 'github',
            host: 'github.com',
            accountLabel: 'Owner',
            avatarUrl: 'https://avatars.githubusercontent.com/u/1',
          },
        ],
      }),
    ).toBe(true);
  });

  it('strictly validates purpose-specific authorization intents and started redirect URLs', () => {
    expect(Value.Check(AuthorizationIntentSchema, { intent: 'sign_in', hostId: 'github.com' })).toBe(true);
    expect(Value.Check(AuthorizationIntentSchema, { intent: 'connect', repositoryUrl: 'https://github.com/org/repo' })).toBe(true);
    expect(Value.Check(AuthorizationIntentSchema, { intent: 'reconnect', connectionId: 'conn-1' })).toBe(true);
    expect(Value.Check(AuthorizationIntentSchema, { intent: 'link_copilot', hostId: 'github.com' })).toBe(true);
    expect(Value.Check(AuthorizationIntentSchema, { intent: 'reconnect_copilot', copilotAccountId: 'cop-1' })).toBe(true);

    expect(Value.Check(AuthorizationIntentSchema, { intent: 'sign_in', hostId: 'github.com', requesterId: 'u2' })).toBe(false);
    expect(Value.Check(AuthorizationIntentSchema, { intent: 'connect', repositoryUrl: 'https://user:secret@github.com/org/repo' })).toBe(false);
    expect(Value.Check(AuthorizationStartedResponse, { authorizationUrl: 'https://github.com/login/oauth/authorize?state=s' })).toBe(true);
    expect(Value.Check(AuthorizationStartedResponse, { authorizationUrl: 'http://github.com/login/oauth/authorize' })).toBe(false);
  });

  it('validates Copilot accounts, default selection, and catalog payloads across billing shapes', () => {
    expect(
      Value.Check(CopilotAccountsResponse, {
        items: [{ id: 'c1', host: 'github.com', accountLabel: 'Owner', state: 'connected', entitlement: 'unverified' }],
        defaultAccountId: 'c1',
      }),
    ).toBe(true);
    expect(Value.Check(CopilotDefaultRequest, { accountId: null })).toBe(true);
    expect(Value.Check(CopilotDefaultRequest, { accountId: 'c1' })).toBe(true);
    expect(Value.Check(CopilotDefaultRequest, { accountId: 'c1', extra: true })).toBe(false);

    expect(
      Value.Check(CopilotCatalogResponse, {
        models: [
          {
            id: 'gpt-5',
            name: 'GPT-5',
            policy: 'enabled',
            reasoning: ['low', 'high'],
            defaultReasoning: 'high',
            tokenPricing: { unit: 'ai_credits', batchSize: 1000, inputPrice: 2, outputPrice: 8 },
          },
        ],
        quota: [
          {
            kind: 'chat',
            unit: 'requests',
            used: 0,
            limit: null,
            unlimited: true,
            resetsAt: null,
          },
        ],
        credits: {
          unit: 'ai_credits',
          used: 12.5,
          limit: 300,
          unlimited: false,
          resetsAt: '2026-12-31T00:00:00.000Z',
        },
      }),
    ).toBe(true);

    expect(
      Value.Check(CopilotCatalogResponse, {
        models: null,
        quota: null,
        credits: {
          unit: 'ai_credits',
          used: 5,
          limit: null,
          unlimited: true,
          resetsAt: null,
        },
      }),
    ).toBe(true);

    expect(
      Value.Check(CopilotCatalogResponse, {
        models: null,
        quota: null,
        credits: {
          unit: 'ai_credits',
          used: 5,
          limit: 100,
          unlimited: true,
          resetsAt: null,
        },
      }),
    ).toBe(false);
  });
});
