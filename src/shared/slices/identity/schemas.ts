import Type, { type Static } from 'typebox';
import {
  at,
  cursorSchema,
  id,
  listOf,
  names,
  nullable,
  strictObject,
  urlSchema,
} from '../../core/schemas.js';
import {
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

const text = Type.String();
const nonempty = Type.String({ minLength: 1 });
const credits = Type.Number({ minimum: 0 });
const identityProvider = names(...IDENTITY_PROVIDERS);

/** Route parameter schema for `/api/auth/:provider/start` and `/auth/:provider/callback`. */
export const ProviderPathParams = strictObject({
  provider: names(...AUTHORIZATION_PROVIDERS),
});

/**
 * Query-string schema for `/auth/:provider/callback`.
 * Intentionally allows provider-appended query parameters (e.g. Entra `session_state`)
 * while requiring `state` and forbidding ambiguous `code` + `error` pairs.
 */
export const CallbackQuery = Type.Union([
  Type.Object({ state: cursorSchema, code: nonempty, error: Type.Optional(Type.Never()) }),
  Type.Object({ state: cursorSchema, error: nonempty, code: Type.Optional(Type.Never()) }),
]);

/** Response schema for `GET /api/auth/csrf`. */
export const CsrfResponse = strictObject({
  csrfToken: nonempty,
});

/** Shared person summary schema (`{ id, displayName }`). */
export const IdentityPersonSchema = strictObject({
  id,
  displayName: text,
});

/** Response schema for `GET /api/me`. */
export const MeResponse = strictObject({
  user: strictObject({
    ...IdentityPersonSchema.properties,
    avatarUrl: nullable(urlSchema),
  }),
  accounts: Type.Array(
    strictObject({
      id,
      provider: identityProvider,
      host: nonempty,
      accountLabel: nonempty,
      avatarUrl: nullable(urlSchema),
    }),
  ),
});

/** Response schema for `GET /api/auth/github/hosts`. */
export const GitHubHostsResponse = listOf(
  strictObject({
    id,
    label: nonempty,
    hostname: nonempty,
  }),
);

/** Discriminated request body schema for purpose-specific OAuth and device authorization flows. */
export const AuthorizationIntentSchema = Type.Union([
  strictObject({ intent: Type.Literal('sign_in'), hostId: id }),
  strictObject({ intent: Type.Literal('connect'), repositoryUrl: urlSchema }),
  strictObject({ intent: Type.Literal('reconnect'), connectionId: id }),
  strictObject({ intent: Type.Literal('link_copilot'), hostId: id }),
  strictObject({ intent: Type.Literal('reconnect_copilot'), copilotAccountId: id }),
]);

/** Response schema for `POST /api/auth/:provider/start`. */
export const AuthorizationStartedResponse = strictObject({
  authorizationUrl: urlSchema,
});

/** Wire schema for a linked GitHub Copilot account item. */
export const CopilotAccountSchema = strictObject({
  id,
  host: nonempty,
  accountLabel: nonempty,
  state: names(...COPILOT_ACCOUNT_STATES),
  entitlement: names(...COPILOT_ENTITLEMENT_STATES),
});

/** Response schema for `GET /api/copilot/accounts`. */
export const CopilotAccountsResponse = strictObject({
  items: Type.Array(CopilotAccountSchema),
  defaultAccountId: nullable(id),
});

export const CopilotTokenPricing = strictObject({
  unit: names(...COPILOT_TOKEN_PRICING_UNITS),
  batchSize: Type.Integer({ minimum: MIN_TOKEN_PRICING_BATCH_SIZE }),
  inputPrice: nullable(credits),
  outputPrice: nullable(credits),
});

/** Response schema for `POST /api/copilot/accounts/:id/catalog`. */
export const CopilotCatalogResponse = strictObject({
  models: nullable(
    Type.Array(
      strictObject({
        id: nonempty,
        name: nonempty,
        policy: names(...COPILOT_MODEL_POLICIES),
        reasoning: Type.Array(nonempty),
        defaultReasoning: nullable(nonempty),
        tokenPricing: Type.Optional(CopilotTokenPricing),
      }),
    ),
  ),
  quota: nullable(
    Type.Array(
      strictObject({
        kind: names(...COPILOT_QUOTA_KINDS),
        unit: Type.Literal(COPILOT_QUOTA_UNIT),
        used: credits,
        limit: nullable(credits),
        unlimited: Type.Boolean(),
        resetsAt: nullable(at),
      }),
    ),
  ),
  credits: nullable(
    Type.Union([
      strictObject({
        unit: Type.Literal(COPILOT_CREDITS_UNIT),
        used: credits,
        limit: nullable(credits),
        unlimited: Type.Literal(false),
        resetsAt: nullable(at),
      }),
      strictObject({
        unit: Type.Literal(COPILOT_CREDITS_UNIT),
        used: credits,
        limit: Type.Null(),
        unlimited: Type.Literal(true),
        resetsAt: nullable(at),
      }),
    ]),
  ),
});

/** Request body schema for `PUT /api/copilot/accounts/default`. */
export const CopilotDefaultRequest = strictObject({
  accountId: nullable(id),
});

/** Map of all `identity` slice TypeBox wire schemas. */
export const IdentitySchemas = {
  providerPath: ProviderPathParams,
  callbackQuery: CallbackQuery,
  csrf: CsrfResponse,
  me: MeResponse,
  hosts: GitHubHostsResponse,
  authorizationIntent: AuthorizationIntentSchema,
  authorizationStarted: AuthorizationStartedResponse,
  copilotAccounts: CopilotAccountsResponse,
  copilotCatalog: CopilotCatalogResponse,
  copilotDefault: CopilotDefaultRequest,
} as const;

/** URL path segment type for supported authorization providers (`'github' | 'azure-devops'`). */
export type AuthorizationProvider = Static<typeof ProviderPathParams>['provider'];

/** Stored/wire identity provider identifier (`'github' | 'azure_devops'`). */
export type IdentityProvider = (typeof IDENTITY_PROVIDERS)[number];

/** Static wire type for `/auth/:provider/callback` query parameters. */
export type CallbackQueryDto = Static<typeof CallbackQuery>;

/** Static wire type for `GET /api/auth/csrf`. */
export type CsrfDto = Static<typeof CsrfResponse>;

/** Static wire type for `GET /api/me`. */
export type MeDto = Static<typeof MeResponse>;

/** Static wire type for `GET /api/auth/github/hosts`. */
export type GitHubHostsDto = Static<typeof GitHubHostsResponse>;

/** Static wire type for purpose-specific authorization intent payloads. */
export type AuthorizationIntent = Static<typeof AuthorizationIntentSchema>;

/** Static wire type for `POST /api/auth/:provider/start`. */
export type AuthorizationStartedDto = Static<typeof AuthorizationStartedResponse>;

/** Static wire type for a linked Copilot account summary. */
export type CopilotAccountDto = Static<typeof CopilotAccountSchema>;

/** Static wire type for `GET /api/copilot/accounts`. */
export type CopilotAccountsDto = Static<typeof CopilotAccountsResponse>;

/** Static wire type for `POST /api/copilot/accounts/:id/catalog`. */
export type CopilotCatalogDto = Static<typeof CopilotCatalogResponse>;

/** Single model entry of a {@link CopilotCatalogDto}. */
export type CatalogModelDto = NonNullable<CopilotCatalogDto['models']>[number];

/** Static wire type for `PUT /api/copilot/accounts/default`. */
export type CopilotDefaultDto = Static<typeof CopilotDefaultRequest>;
