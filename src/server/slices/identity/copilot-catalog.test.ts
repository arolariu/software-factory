import { expect, it, vi } from 'vitest';
import { createCopilotCatalog, inspectCatalog } from './copilot-catalog.js';

const authenticated = async () => ({ isAuthenticated: true, authType: 'token' });
const getQuota = vi.fn(async () => ({
  quotaSnapshots: {
    premium_interactions: { isUnlimitedEntitlement: false, usedRequests: 12, entitlementRequests: 100, resetDate: '2026-12-01T00:00:00Z' },
    chat: { isUnlimitedEntitlement: true, usedRequests: 0, entitlementRequests: -1 },
  },
}));

it('preserves provider units, unlimited quota, policy-disabled models and model configuration without leaking raw fields', async () => {
  const result = await inspectCatalog({
    getAuthStatus: authenticated,
    listModels: async () => [
      { id: 'm1', name: 'Model One', supportedReasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high', token: 'not-for-ui' },
      { id: 'm2', name: 'Model Two', policy: { state: 'disabled' } },
    ],
    rpc: { account: { getQuota } },
  });
  expect(result).toEqual({
    models: [
      { id: 'm1', name: 'Model One', policy: 'unknown', reasoning: ['low', 'high'], defaultReasoning: 'high' },
      { id: 'm2', name: 'Model Two', policy: 'disabled', reasoning: [], defaultReasoning: null },
    ],
    quota: [
      { kind: 'chat', unit: 'requests', used: 0, limit: null, unlimited: true, resetsAt: null },
      { kind: 'premium_interactions', unit: 'requests', used: 12, limit: 100, unlimited: false, resetsAt: '2026-12-01T00:00:00.000Z' },
    ],
    credits: null,
  });
});

it('retains the available source and distinguishes missing quota, malformed data, and an empty model inventory', async () => {
  expect(await inspectCatalog({
    getAuthStatus: authenticated, listModels: async () => [{ id: 'kept', name: 'Kept', policy: { state: 'enabled' } }],
    rpc: { account: { getQuota: async () => { throw new Error('SDK details never reach the DTO'); } } },
  })).toEqual({ models: [{ id: 'kept', name: 'Kept', policy: 'enabled', reasoning: [], defaultReasoning: null }], quota: null, credits: null });
  expect(await inspectCatalog({
    getAuthStatus: authenticated, listModels: async () => [],
    rpc: { account: { getQuota: async () => ({ quotaSnapshots: { chat: { usedRequests: -2 } } }) } },
  })).toEqual({ models: [], quota: null, credits: null });
  expect(await inspectCatalog({
    getAuthStatus: authenticated, listModels: async () => [{ id: 'bad' }],
    rpc: { account: { getQuota: async () => ({ quotaSnapshots: {} }) } },
  })).toEqual({ models: null, quota: [], credits: null });
  expect(await inspectCatalog({
    getAuthStatus: authenticated, listModels: async () => { throw new Error('Catalog unavailable'); },
    rpc: { account: { getQuota: async () => ({
      quotaSnapshots: { chat: { isUnlimitedEntitlement: false, usedRequests: 0, entitlementRequests: 0 } },
    }) } },
  })).toEqual({
    models: null, quota: [{ kind: 'chat', unit: 'requests', used: 0, limit: 0, unlimited: false, resetsAt: null }], credits: null,
  });
  expect(await inspectCatalog({
    getAuthStatus: authenticated, listModels: async () => [{ id: 'a', name: 'Terms required', policy: { state: 'unconfigured' } }],
    rpc: { account: { getQuota: async () => ({ quotaSnapshots: null }) } },
  })).toEqual({
    models: [{ id: 'a', name: 'Terms required', policy: 'unconfigured', reasoning: [], defaultReasoning: null }], quota: null, credits: null,
  });
});

it('never reads the catalog without SDK-confirmed token authentication', async () => {
  const listModels = vi.fn();
  await expect(inspectCatalog({
    getAuthStatus: async () => ({ isAuthenticated: true, authType: 'user' }), listModels, rpc: { account: { getQuota } },
  })).rejects.toThrow('COPILOT_REAUTH_REQUIRED');
  await expect(inspectCatalog({
    getAuthStatus: async () => ({ isAuthenticated: false }), listModels, rpc: { account: { getQuota } },
  })).rejects.toThrow('COPILOT_REAUTH_REQUIRED');
  expect(listModels).not.toHaveBeenCalled();
});

it('shows only prices associated with an unambiguous SDK billing unit', async () => {
  const prices = { inputPrice: 3, outputPrice: 0, batchSize: 1_000 };
  const listTokenPriceUnits = vi.fn(async () => ({
    units: [
      { modelId: 'published', unit: 'ai_credits' },
      { modelId: 'nano', unit: 'nano_aiu' },
      { modelId: 'ambiguous', unit: 'ai_credits' },
      { modelId: 'ambiguous', unit: 'nano_aiu' },
      { modelId: 'unsupported', unit: 'unverified' },
      { modelId: 'input', unit: 'ai_credits' },
      { modelId: 'output', unit: 'ai_credits' },
      { modelId: 'no-amount', unit: 'ai_credits' },
    ],
  }));
  const client = {
    getAuthStatus: authenticated,
    listModels: async () => [
      ...['published', 'nano', 'ambiguous', 'unsupported', 'missing'].map((id) => ({
        id, name: id, billing: { tokenPrices: prices, irrelevant: 'raw-payload' },
      })),
      { id: 'input', name: 'input', billing: { tokenPrices: { batchSize: 10, inputPrice: 1 } } },
      { id: 'output', name: 'output', billing: { tokenPrices: { batchSize: 10, outputPrice: 2 } } },
      { id: 'no-amount', name: 'no-amount', billing: { tokenPrices: { batchSize: 10 } } },
    ],
    rpc: { account: { getQuota }, models: { listTokenPriceUnits } },
  };
  const catalog = await inspectCatalog(client);
  expect(catalog.models?.map(({ tokenPricing }) => tokenPricing ?? null)).toEqual([
    { unit: 'ai_credits', batchSize: 1_000, inputPrice: 3, outputPrice: 0 },
    { unit: 'nano_aiu', batchSize: 1_000, inputPrice: 3, outputPrice: 0 },
    null, null, null,
    { unit: 'ai_credits', batchSize: 10, inputPrice: 1, outputPrice: null },
    { unit: 'ai_credits', batchSize: 10, inputPrice: null, outputPrice: 2 },
    null,
  ]);
  expect(listTokenPriceUnits).toHaveBeenCalledTimes(1);
  listTokenPriceUnits.mockRejectedValueOnce(new Error('Unavailable'));
  expect((await inspectCatalog(client)).models?.every((row) => row.tokenPricing === undefined)).toBe(true);
  const withoutPrices = await inspectCatalog({ ...client, listModels: async () => [{ id: 'free', name: 'uncategorized' }] });
  expect(withoutPrices.models?.[0]?.tokenPricing).toBeUndefined();
  expect(listTokenPriceUnits).toHaveBeenCalledTimes(2);
});

it('coalesces requests for one credential, caps concurrency, and rejects data after credential rotation', async () => {
  const pending = Promise.withResolvers<{ models: null; quota: null; credits: null }>();
  const tokenForAccount = vi.fn(async (id: string) => `${id}-v1`);
  const inspect = vi.fn(() => pending.promise);
  const read = createCopilotCatalog(tokenForAccount, inspect);
  const user = { id: 'alice' };
  const first = read(user, 'a');
  const duplicate = read(user, 'a');
  const others = ['b', 'c', 'd'].map((id) => read(user, id));
  await expect(read(user, 'e')).rejects.toThrow('RATE_LIMITED');
  expect(inspect.mock.calls).toHaveLength(4);
  tokenForAccount.mockImplementation(async (id) => id === 'a' ? `${id}-v2` : `${id}-v1`);
  const mismatch = expect(Promise.all([first, duplicate])).rejects.toThrow('ACCESS_UNVERIFIED');
  pending.resolve({ models: null, quota: null, credits: null });
  await mismatch;
  expect(await Promise.all(others)).toEqual(Array(3).fill({ models: null, quota: null, credits: null }));
  expect(await read(user, 'a')).toEqual({ models: null, quota: null, credits: null });
  expect(inspect.mock.calls).toHaveLength(5);
});

it('extracts AI credits for token-based-billing accounts using the authoritative reset date without duplicating request quota', async () => {
  const result = await inspectCatalog({
    getAuthStatus: authenticated,
    listModels: async () => [],
    rpc: {
      account: {
        getQuota: async () => ({
          quotaSnapshots: {
            chat: { isUnlimitedEntitlement: true, usedRequests: 0, entitlementRequests: 0, resetDate: '2026-12-05T19:56:49.866Z', tokenBasedBilling: true },
            premium_interactions: {
              isUnlimitedEntitlement: false,
              usedRequests: 62000,
              entitlementRequests: 1000000,
              resetDate: '2026-12-05T19:56:49.866Z',
              tokenBasedBilling: true,
            },
          },
        }),
        getCurrentAuth: async () => ({
          authInfo: {
            type: 'token',
            token: 'secret-never-exposed',
            copilotUser: {
              token_based_billing: true,
              quota_reset_date_utc: '2027-01-01T00:00:00.000Z',
              quota_snapshots: {
                premium_interactions: {
                  timestamp_utc: '2026-12-05T19:56:49.866Z',
                  quota_reset_at: 0,
                  token_based_billing: true,
                },
              },
            },
          },
        }),
      },
    },
  });
  expect(result).toEqual({
    models: [],
    quota: [
      { kind: 'chat', unit: 'requests', used: 0, limit: null, unlimited: true, resetsAt: '2027-01-01T00:00:00.000Z' },
    ],
    credits: {
      unit: 'ai_credits',
      used: 62000,
      limit: 1000000,
      unlimited: false,
      resetsAt: '2027-01-01T00:00:00.000Z',
    },
  });
  expect(JSON.stringify(result)).not.toContain('secret-never-exposed');
});

it('handles token-based-billing credit variants, reset date sources, and auth lookup failures', async () => {
  const unlimited = await inspectCatalog({
    getAuthStatus: authenticated,
    listModels: async () => [],
    rpc: {
      account: {
        getQuota: async () => ({
          quotaSnapshots: {
            premium_interactions: { isUnlimitedEntitlement: true, usedRequests: 42, entitlementRequests: 100, tokenBasedBilling: true },
          },
        }),
        getCurrentAuth: async () => ({
          authInfo: {
            copilotUser: {
              quota_snapshots: { premium_interactions: { quota_reset_at: 1_798_761_600 } },
            },
          },
        }),
      },
    },
  });
  expect(unlimited.credits).toEqual({
    unit: 'ai_credits', used: 42, limit: null, unlimited: true, resetsAt: '2027-01-01T00:00:00.000Z',
  });
  expect(unlimited.quota).toEqual([]);

  const fromAuthFlag = await inspectCatalog({
    getAuthStatus: authenticated,
    listModels: async () => [],
    rpc: {
      account: {
        getQuota: async () => ({
          quotaSnapshots: {
            premium_interactions: { isUnlimitedEntitlement: false, usedRequests: 15, entitlementRequests: -1, resetDate: '2026-12-05T19:56:49.866Z' },
          },
        }),
        getCurrentAuth: async () => ({
          authInfo: {
            copilotUser: {
              token_based_billing: true,
              quota_snapshots: { premium_interactions: { timestamp_utc: '2026-12-05T19:56:49.866Z' } },
            },
          },
        }),
      },
    },
  });
  expect(fromAuthFlag.credits).toEqual({
    unit: 'ai_credits', used: 15, limit: null, unlimited: false, resetsAt: null,
  });

  const authFailed = await inspectCatalog({
    getAuthStatus: authenticated,
    listModels: async () => [],
    rpc: {
      account: {
        getQuota: async () => ({
          quotaSnapshots: {
            premium_interactions: {
              isUnlimitedEntitlement: false, usedRequests: 125, entitlementRequests: 100,
              resetDate: '2027-02-01T00:00:00Z', tokenBasedBilling: true,
            },
          },
        }),
        getCurrentAuth: async () => { throw new Error('auth details unavailable'); },
      },
    },
  });
  expect(authFailed.credits).toEqual({
    unit: 'ai_credits', used: 125, limit: 100, unlimited: false, resetsAt: '2027-02-01T00:00:00.000Z',
  });

  const explicitRequestQuota = await inspectCatalog({
    getAuthStatus: authenticated,
    listModels: async () => [],
    rpc: {
      account: {
        getQuota: async () => ({
          quotaSnapshots: {
            premium_interactions: {
              isUnlimitedEntitlement: false, usedRequests: 10, entitlementRequests: 300,
              resetDate: '2027-01-01T00:00:00Z', tokenBasedBilling: false,
            },
          },
        }),
        getCurrentAuth: async () => ({ authInfo: { copilotUser: { token_based_billing: true } } }),
      },
    },
  });
  expect(explicitRequestQuota.credits).toBeNull();
  expect(explicitRequestQuota.quota).toEqual([
    { kind: 'premium_interactions', unit: 'requests', used: 10, limit: 300, unlimited: false, resetsAt: '2027-01-01T00:00:00.000Z' },
  ]);
});
