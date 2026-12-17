/** URL path segment names identifying supported OAuth/device authorization providers. */
export const AUTHORIZATION_PROVIDERS = ['github', 'azure-devops'] as const;

/** Normalized wire and storage provider identifiers for linked user/repository accounts. */
export const IDENTITY_PROVIDERS = ['github', 'azure_devops'] as const;

/** Purpose-specific authorization intent discriminants accepted by `/api/auth/:provider/start` and `/api/authorization/flows`. */
export const AUTHORIZATION_INTENT_KINDS = [
  'sign_in',
  'connect',
  'reconnect',
  'link_copilot',
  'reconnect_copilot',
] as const;

/** Connection lifecycle states reported for linked GitHub Copilot accounts. */
export const COPILOT_ACCOUNT_STATES = ['connected', 'needs_auth'] as const;

/** Copilot subscription entitlement verification states surfaced on account summaries. */
export const COPILOT_ENTITLEMENT_STATES = ['verified', 'unavailable', 'unverified'] as const;

/** Organization/enterprise policy states reported per model in the Copilot catalog. */
export const COPILOT_MODEL_POLICIES = ['enabled', 'disabled', 'unconfigured', 'unknown'] as const;

/** Unambiguous token-based billing units published by the Copilot SDK model catalog. */
export const COPILOT_TOKEN_PRICING_UNITS = ['ai_credits', 'nano_aiu'] as const;

/** Copilot quota snapshot categories returned by `rpc.account.getQuota`. */
export const COPILOT_QUOTA_KINDS = ['chat', 'completions', 'premium_interactions'] as const;

/** Wire unit literal for request-counted Copilot quota snapshots. */
export const COPILOT_QUOTA_UNIT = 'requests' as const;

/** Wire unit literal for token-billed Copilot AI credit entitlements. */
export const COPILOT_CREDITS_UNIT = 'ai_credits' as const;

/** Minimum positive token batch denominator allowed on model token-pricing metadata. */
export const MIN_TOKEN_PRICING_BATCH_SIZE = 1;
