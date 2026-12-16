import Type from 'typebox';
import Value from 'typebox/value';
import type { Requester } from '../../../shared/core/types.js';
import { COPILOT_QUOTA_KINDS } from '../../../shared/slices/identity/constants.js';
import type { CopilotCatalogDto } from '../../../shared/slices/identity/schemas.js';
import { createSdk, startCopilotRuntime } from '../../core/copilot/runtime.js';
import { ApiFailure } from '../../core/http/problems.js';
import { sha256Hex } from '../../core/security/digest.js';
import { domainOperation } from '../../core/telemetry/domain.js';
import {
  CATALOG_RATE_LIMIT_RETRY_AFTER_SECONDS,
  MAX_CATALOG_LABEL_LENGTH,
  MAX_CATALOG_MODELS,
  MAX_CATALOG_REASONING_EFFORTS,
  MAX_CONCURRENT_CATALOG_INSPECTIONS,
} from './constants.js';

/** Minimal Copilot SDK client surface required to read model inventory, token pricing, and account quota. */
export interface CatalogReader {
  getAuthStatus(): Promise<{ isAuthenticated: boolean; authType?: string }>;
  listModels(): Promise<unknown>;
  rpc: {
    account: {
      getQuota(input: Record<never, never>): Promise<unknown>;
      getCurrentAuth?: () => Promise<unknown>;
    };
    models?: { listTokenPriceUnits(): Promise<unknown> };
  };
}

const label = Type.String({ minLength: 1, maxLength: MAX_CATALOG_LABEL_LENGTH });
const catalogModels = Type.Array(
  Type.Object({
    id: label,
    name: label,
    policy: Type.Optional(Type.Object({ state: Type.String() })),
    supportedReasoningEfforts: Type.Optional(
      Type.Array(label, { maxItems: MAX_CATALOG_REASONING_EFFORTS }),
    ),
    defaultReasoningEffort: Type.Optional(label),
    billing: Type.Optional(Type.Unknown()),
  }),
  { maxItems: MAX_CATALOG_MODELS },
);
const price = Type.Number({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const tokenPrices = Type.Object({
  batchSize: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  inputPrice: Type.Optional(price),
  outputPrice: Type.Optional(price),
});
const billing = Type.Object({ tokenPrices });
const priceUnits = Type.Object({
  units: Type.Array(
    Type.Object({ modelId: label, unit: Type.String() }),
    { maxItems: MAX_CATALOG_MODELS },
  ),
});
const quotaResult = Type.Object({ quotaSnapshots: Type.Record(Type.String(), Type.Unknown()) });
const quotaItem = Type.Object({
  isUnlimitedEntitlement: Type.Boolean(),
  usedRequests: Type.Number({ minimum: 0 }),
  entitlementRequests: Type.Number({ minimum: -1 }),
  resetDate: Type.Optional(Type.String()),
  tokenBasedBilling: Type.Optional(Type.Boolean()),
});
const rawSnapshotMeta = Type.Object({
  timestamp_utc: Type.Optional(Type.String()),
  quota_reset_at: Type.Optional(Type.Number()),
  token_based_billing: Type.Optional(Type.Boolean()),
});
const currentAuthResult = Type.Object({
  authInfo: Type.Optional(
    Type.Object({
      copilotUser: Type.Optional(
        Type.Object({
          token_based_billing: Type.Optional(Type.Boolean()),
          quota_reset_date_utc: Type.Optional(Type.String()),
          quota_reset_date: Type.Optional(Type.String()),
          quota_snapshots: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
        }),
      ),
    }),
  ),
});
type QuotaKind = (typeof COPILOT_QUOTA_KINDS)[number];
interface AuthBilling {
  tokenBasedBilling: boolean;
  accountResetAt: string | null;
  snapshots: Map<
    QuotaKind,
    { resetAt: string | null; timestampUtc: string | null; tokenBasedBilling?: boolean }
  >;
}

async function modelsView(
  raw: unknown,
  modelsRpc: CatalogReader['rpc']['models'],
): Promise<CopilotCatalogDto['models']> {
  if (!Value.Check(catalogModels, raw)) return null;
  const parsed = raw.map((model) => ({
    model,
    prices: Value.Check(billing, model.billing) ? model.billing.tokenPrices : null,
  }));
  const units = new Map<string, 'ai_credits' | 'nano_aiu' | null>();
  if (modelsRpc && parsed.some(({ prices }) => prices !== null)) {
    const rawUnits = await modelsRpc.listTokenPriceUnits().catch(() => null);
    if (Value.Check(priceUnits, rawUnits)) {
      for (const { modelId, unit } of rawUnits.units) {
        units.set(
          modelId,
          !units.has(modelId) && (unit === 'ai_credits' || unit === 'nano_aiu') ? unit : null,
        );
      }
    }
  }
  return parsed.map(({ model, prices }) => {
    const policy = model.policy?.state;
    const reasoning = model.supportedReasoningEfforts ?? [];
    const unit = units.get(model.id);
    const tokenPricing =
      unit && prices && (prices.inputPrice !== undefined || prices.outputPrice !== undefined)
        ? {
            unit,
            batchSize: prices.batchSize,
            inputPrice: prices.inputPrice ?? null,
            outputPrice: prices.outputPrice ?? null,
          }
        : undefined;
    return {
      id: model.id,
      name: model.name,
      reasoning,
      policy:
        policy === 'enabled' || policy === 'disabled' || policy === 'unconfigured'
          ? policy
          : 'unknown',
      defaultReasoning: reasoning.find((effort) => effort === model.defaultReasoningEffort) ?? null,
      ...(tokenPricing && { tokenPricing }),
    };
  });
}

function isoTimestamp(value: string | undefined): string | null {
  const parsed = Date.parse(value ?? '');
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function authBilling(raw: unknown): AuthBilling {
  const snapshots: AuthBilling['snapshots'] = new Map();
  if (!Value.Check(currentAuthResult, raw) || !raw.authInfo?.copilotUser) {
    return { tokenBasedBilling: false, accountResetAt: null, snapshots };
  }
  const user = raw.authInfo.copilotUser;
  const accountResetAt =
    isoTimestamp(user.quota_reset_date_utc) ?? isoTimestamp(user.quota_reset_date);
  for (const kind of COPILOT_QUOTA_KINDS) {
    const meta = user.quota_snapshots?.[kind];
    if (!Value.Check(rawSnapshotMeta, meta)) continue;
    const resetAt =
      typeof meta.quota_reset_at === 'number' &&
      Number.isFinite(meta.quota_reset_at) &&
      meta.quota_reset_at > 0
        ? new Date(meta.quota_reset_at * 1_000).toISOString()
        : null;
    snapshots.set(kind, {
      resetAt,
      timestampUtc: isoTimestamp(meta.timestamp_utc),
      ...(meta.token_based_billing !== undefined && {
        tokenBasedBilling: meta.token_based_billing,
      }),
    });
  }
  return { tokenBasedBilling: user.token_based_billing === true, accountResetAt, snapshots };
}

function resolveResetAt(
  snapshotReset: string | undefined,
  kind: QuotaKind,
  billingInfo: AuthBilling,
): string | null {
  const meta = billingInfo.snapshots.get(kind);
  if (meta?.resetAt) return meta.resetAt;
  if (billingInfo.accountResetAt) return billingInfo.accountResetAt;
  const fallback = isoTimestamp(snapshotReset);
  if (fallback && meta?.timestampUtc && fallback === meta.timestampUtc) return null;
  return fallback;
}

function quotaAndCredits(
  raw: unknown,
  billingInfo: AuthBilling,
): Pick<CopilotCatalogDto, 'quota' | 'credits'> {
  if (!Value.Check(quotaResult, raw)) return { quota: null, credits: null };
  const quota: NonNullable<CopilotCatalogDto['quota']> = [];
  let credits: CopilotCatalogDto['credits'] = null;
  for (const kind of COPILOT_QUOTA_KINDS) {
    const value = raw.quotaSnapshots[kind];
    if (value === undefined) continue;
    if (!Value.Check(quotaItem, value)) return { quota: null, credits: null };
    const resetsAt = resolveResetAt(value.resetDate, kind, billingInfo);
    if (kind === 'premium_interactions') {
      const meta = billingInfo.snapshots.get(kind);
      const isCredits =
        value.tokenBasedBilling === true ||
        (value.tokenBasedBilling !== false &&
          (meta?.tokenBasedBilling === true || billingInfo.tokenBasedBilling));
      if (isCredits) {
        credits = value.isUnlimitedEntitlement
          ? { unit: 'ai_credits', used: value.usedRequests, limit: null, unlimited: true, resetsAt }
          : {
              unit: 'ai_credits',
              used: value.usedRequests,
              limit: value.entitlementRequests < 0 ? null : value.entitlementRequests,
              unlimited: false,
              resetsAt,
            };
        continue;
      }
    }
    quota.push({
      kind,
      unit: 'requests',
      used: value.usedRequests,
      unlimited: value.isUnlimitedEntitlement,
      limit:
        value.isUnlimitedEntitlement || value.entitlementRequests < 0
          ? null
          : value.entitlementRequests,
      resetsAt,
    });
  }
  return { quota, credits };
}

/** Reads and sanitizes the model inventory, request quotas, and AI credit entitlement from an authenticated SDK client. */
export async function inspectCatalog(client: CatalogReader): Promise<CopilotCatalogDto> {
  const status = await client.getAuthStatus();
  if (!status.isAuthenticated || status.authType !== 'token') {
    throw new ApiFailure('COPILOT_REAUTH_REQUIRED');
  }
  const [models, quota, auth] = await Promise.allSettled([
    client.listModels().then((raw) => modelsView(raw, client.rpc.models)),
    client.rpc.account.getQuota({}),
    client.rpc.account.getCurrentAuth?.() ?? Promise.resolve(null),
  ]);
  const resolved =
    quota.status === 'fulfilled'
      ? quotaAndCredits(
          quota.value,
          authBilling(auth.status === 'fulfilled' ? auth.value : null),
        )
      : { quota: null, credits: null };
  return {
    models: models.status === 'fulfilled' ? models.value : null,
    quota: resolved.quota,
    credits: resolved.credits,
  };
}

/** Starts an isolated Copilot SDK child runtime for `token` and runs {@link inspectCatalog}. */
export const inspectCatalogWithSdk = (token: string): Promise<CopilotCatalogDto> =>
  startCopilotRuntime(token, createSdk, inspectCatalog);

/** Async catalog inspector signature accepting a verified GitHub Copilot token. */
export type CatalogInspection = (token: string) => Promise<CopilotCatalogDto>;

/**
 * Creates a deduplicating, concurrency-capped Copilot catalog reader that re-verifies
 * grant token freshness before returning cached in-flight results.
 */
export function createCopilotCatalog(
  tokenForAccount: (id: string, requester: Requester) => Promise<string>,
  inspect: CatalogInspection,
) {
  const active = new Map<string, ReturnType<CatalogInspection>>();
  return async (requester: Requester, accountId: string): Promise<CopilotCatalogDto> =>
    domainOperation(
      'copilot.catalog',
      {},
      async () => {
        const token = await tokenForAccount(accountId, requester);
        const key = sha256Hex(JSON.stringify([requester.id, accountId, token]));
        let task = active.get(key);
        if (!task) {
          if (active.size >= MAX_CONCURRENT_CATALOG_INSPECTIONS) {
            throw new ApiFailure('RATE_LIMITED', CATALOG_RATE_LIMIT_RETRY_AFTER_SECONDS);
          }
          task = inspect(token).finally(() => active.delete(key));
          active.set(key, task);
        }
        const result = await task;
        if ((await tokenForAccount(accountId, requester)) !== token) {
          throw new ApiFailure('ACCESS_UNVERIFIED');
        }
        return result;
      },
      () => false,
      false,
    );
}
